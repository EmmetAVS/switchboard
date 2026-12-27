import type { Param, Sql } from "../storage/sql";
import { UserError } from "./ids";
import { checkFields, IDEA_INTENTS, ideaText, oneOf, type IdeaAttribution, type IdeaIntent, type IdeaSearch, type IdeaStatus } from "./ideas-input";

const STOP_WORDS = new Set(`a an and are as at be been can could did do does for from had has have how i if in is it its
  let me my now of on or our should so than that the their them then there these they this to us was we were what when
  where which who will with would you your idea ideas find search about related recommend reconsider`.split(/\s+/));

function terms(value: string): string[] {
  const tokens = value.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return [...new Set(tokens.filter((token) => token.length > 1 && !STOP_WORDS.has(token)))];
}

// Padding makes a match on a whole token and keeps user input out of SQL syntax.
export const ideaSearchText = (...texts: (string | null)[]) => ` ${terms(texts.join(" ")).join(" ")} `;

// A connector can describe who originated an idea, but cannot verify the user's interest.
const userEvidence = `e.idea_id = i.id AND e.attribution IN ('user', 'endorsed')
  AND NOT EXISTS (SELECT 1 FROM idea_autonomous_evidence ax WHERE ax.evidence_id = e.id)`;
const autoEpisodes = `(SELECT COUNT(DISTINCT e.episode) FROM idea_evidence e
  JOIN idea_autonomous_evidence ax ON ax.evidence_id = e.id WHERE e.idea_id = i.id)`;
export const ideaOwnerEndorsed = `EXISTS (SELECT 1 FROM idea_evidence e WHERE ${userEvidence} AND e.attribution = 'endorsed')`;
const episodes = `(SELECT COUNT(DISTINCT e.episode) FROM idea_evidence e WHERE ${userEvidence})`;
const recentEpisode = `EXISTS (SELECT 1 FROM idea_evidence e WHERE ${userEvidence} AND e.episode IS NOT NULL
  GROUP BY e.episode HAVING MIN(e.at) BETWEEN ? AND ?)`;
const CONTEXT_DAYS = 90;

export const ideaSummaryColumns = `i.id, i.title, i.summary, i.status, i.suppressed, i.attribution, i.updated_at,
  CASE WHEN NOT EXISTS (SELECT 1 FROM idea_autonomous_evidence ax WHERE ax.evidence_id = i.anchor_evidence_id AND ax.timestamp_known = 0)
    THEN i.created_at END AS created_at,
  EXISTS (SELECT 1 FROM idea_autonomous_evidence ax WHERE ax.evidence_id = i.anchor_evidence_id) AS autonomous_origin,
  ${autoEpisodes} AS autonomous_episodes, ${ideaOwnerEndorsed} AS independently_endorsed,
  i.constraint_text AS "constraint", i.revisit, ${episodes} AS episodes,
  (SELECT MAX(e.at) FROM idea_evidence e WHERE ${userEvidence}) AS last_user_at`;

export interface IdeaSummaryRow {
  id: string;
  title: string;
  summary: string;
  status: IdeaStatus;
  suppressed: number;
  attribution: IdeaAttribution;
  constraint: string | null;
  revisit: string | null;
  episodes: number;
  autonomous_origin: number;
  autonomous_episodes: number;
  independently_endorsed: number;
  last_user_at: number | null;
  created_at: number | null;
  updated_at: number;
}

export const ideaSummary = ({ suppressed, autonomous_origin, independently_endorsed, ...row }: IdeaSummaryRow) => ({
  ...row, suppressed: suppressed === 1, autonomous_origin: autonomous_origin === 1, independently_endorsed: independently_endorsed === 1,
});

function matchReason(intent: IdeaIntent, row: IdeaSummaryRow, query: string) {
  switch (intent) {
    case "history": return query ? "Matching words in the archive" : "Owner archive history";
    case "related": return "Matching words in the current idea";
    case "recommend": return row.status === "active" ? "Topic match and owner marked active" : "Topic match with recent independent user discussions";
    case "recurring": return "Topic match with recent independent user discussions";
    case "reconsider": return "Matching words in a recorded constraint or revisit condition";
  }
}

export async function searchIdeas(db: Sql, input: IdeaSearch, clock = Date.now) {
  checkFields(input, ["intent", "query", "limit", "offset"]);
  const intent = oneOf(input.intent, IDEA_INTENTS, "search intent");
  const query = input.query === undefined ? "" : ideaText(input.query, "query", 500);
  const limit = input.limit === undefined ? 20 : input.limit;
  const offset = input.offset === undefined ? 0 : input.offset;
  if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(offset) || offset < 0) throw new UserError("Invalid archive page");
  const page = [Math.min(limit, 50), offset];

  if (intent === "history" && !query) {
    const rows = await db.all<IdeaSummaryRow>(`SELECT ${ideaSummaryColumns} FROM ideas i ORDER BY i.created_at DESC, i.id LIMIT ? OFFSET ?`, ...page);
    return rows.map((row) => ({ ...ideaSummary(row), reason: matchReason(intent, row, query) }));
  }

  const words = terms(query);
  if (words.length > 24) throw new UserError("Use at most 24 distinct search words");
  if (words.length < (intent === "history" ? 1 : 2)) return [];

  const context = `suppressed = 0 AND status NOT IN ('abandoned', 'rejected')`;
  const candidates = intent === "history"
    ? `SELECT id, search_text AS text, 1 AS canonical FROM ideas
       UNION ALL SELECT idea_id, search_text, 0 FROM idea_evidence`
    : `SELECT id, ${intent === "reconsider" ? "revisit_text" : "search_text"} AS text, 1 AS canonical FROM ideas WHERE ${context}`;

  let eligibility = "";
  const params: Param[] = words.map((word) => ` ${word} `);
  if (intent === "reconsider") eligibility = "WHERE i.status = 'deferred'";
  if (intent === "recommend" || intent === "recurring") {
    const support = `(${episodes} >= 2 AND ${recentEpisode})`;
    const active = intent === "recommend" ? "i.status = 'active' OR " : "";
    eligibility = `WHERE i.status != 'deferred' AND (${active}${support})`;
    const now = clock();
    params.push(now - CONTEXT_DAYS * 86_400_000, now);
  }

  const rows = await db.all<IdeaSummaryRow>(`WITH words(term) AS (VALUES ${words.map(() => "(?)").join(", ")}),
    candidates(id, text, canonical) AS (${candidates}),
    scored AS (
      SELECT id, canonical, (SELECT COUNT(*) FROM words WHERE instr(candidates.text, words.term) > 0) AS matches FROM candidates
    ), hits AS (
      SELECT id, MAX(matches * 2 + canonical) AS rank FROM scored
      WHERE matches ${intent === "history" ? "> 0" : `= ${words.length}`} GROUP BY id
    )
    SELECT ${ideaSummaryColumns} FROM hits JOIN ideas i ON i.id = hits.id ${eligibility}
    ORDER BY hits.rank DESC, i.created_at DESC, i.id LIMIT ? OFFSET ?`, ...params, ...page);
  return rows.map((row) => ({ ...ideaSummary(row), reason: matchReason(intent, row, query) }));
}
