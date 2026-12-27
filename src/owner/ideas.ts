// The private Ideas dashboard API. Text, provenance and record IDs stay in JSON bodies.
import { auditStmt } from "../core/audit";
import { publicIds } from "../core/agent-ids";
import {
  acceptIdeaSuggestion, dismissIdeaSuggestion, getIdeaAccess, ideaArchiveEnabled, listIdeaShares, listIdeaSuggestions,
  setAutonomousIdeaAccess, setIdeaAccessEnabled, setIdeaGrantAccess, shareIdea, unshareIdea,
} from "../core/idea-access";
import {
  captureIdea, deleteIdea, editIdea, getIdea, mergeIdeas, searchIdeas, splitIdea,
  type IdeaCapture, type IdeaPatch,
} from "../core/ideas";
import { listAutonomousIdeas } from "../core/ideas-autonomous";
import { captureInput, IDEA_ATTRIBUTIONS, IDEA_INTENTS, IDEA_STATUSES } from "../core/ideas-input";
import { now, randomId, UserError } from "../core/ids";
import type { OwnerDeps, OwnerRouteRegistrar } from "./api";

const TITLE = 240, SUMMARY = 4000, NOTE = 1000, SOURCE = 320, QUERY = 500;
const SHARE_TITLE = 160, SHARE_SUMMARY = 2400;
const IMPORT_BATCH = 6, IMPORT_BYTES = 192 * 1024, BODY_BYTES = 48 * 1024;
type RecordBody = Record<string, unknown>;

function record(value: unknown, allowed: string[]): RecordBody {
  if (value === null || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) {
    throw new UserError("expected a JSON object");
  }
  if (Object.keys(value).some((key) => !allowed.includes(key))) throw new UserError("unexpected Ideas field");
  return value as RecordBody;
}

function str(value: unknown, field: string, max: number, required: true): string;
function str(value: unknown, field: string, max: number, required?: false): string | undefined;
function str(value: unknown, field: string, max: number, required = false) {
  if (value === undefined && !required) return undefined;
  if (typeof value !== "string" || value.length > max || (required && !value.trim())) {
    throw new UserError(`${field} must be ${required ? "nonblank " : ""}text of at most ${max} characters`);
  }
  return value;
}

function id(value: unknown, field = "idea id") {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) throw new UserError(`invalid ${field}`);
  return value;
}

function bool(value: unknown, field: string) {
  if (typeof value !== "boolean") throw new UserError(`${field} must be true or false`);
  return value;
}

function choice<T extends string>(value: unknown, options: readonly T[], field: string): T {
  if (!options.includes(value as T)) throw new UserError(`invalid ${field}`);
  return value as T;
}

function integer(value: unknown, field: string, min: number, max: number) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) throw new UserError(`invalid ${field}`);
  return value;
}

function page(body: RecordBody) {
  // Leave one row for the next-page check while keeping each core query within its limit.
  const limit = body.limit === undefined ? 20 : integer(body.limit, "page size", 1, 49);
  const offset = body.offset === undefined ? 0 : integer(body.offset, "page offset", 0, Number.MAX_SAFE_INTEGER - limit);
  return { limit, offset };
}

function paged<T>(rows: T[], { limit, offset }: { limit: number; offset: number }) {
  return { rows: rows.slice(0, limit), next: rows.length > limit ? offset + limit : null };
}

async function readJson(req: Request, max: number): Promise<unknown> {
  if (req.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json" || !req.body) {
    throw new UserError("send a JSON request");
  }
  if (Number(req.headers.get("content-length")) > max) throw new UserError("Ideas request is too large");

  const reader = req.body.getReader(), parts: string[] = [];
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) throw new UserError("Ideas request is too large");
      parts.push(decoder.decode(value, { stream: true }));
    }
    parts.push(decoder.decode());
    return JSON.parse(parts.join(""));
  } catch (error) {
    await reader.cancel().catch(() => {});
    if (error instanceof UserError) throw error;
    throw new UserError("invalid JSON request");
  } finally {
    reader.releaseLock();
  }
}

function auditOwner(deps: OwnerDeps, action: string, detail?: Record<string, boolean | number>) {
  return deps.db.batch([auditStmt({ actor: "owner", action: `ideas.${action}`, decision: "allow", detail }, deps.clock?.())]);
}

function importRecord(value: unknown, at: number): IdeaCapture {
  const b = record(value, ["title", "summary", "source", "event", "episode", "at", "attribution"]);
  const source = str(b.source, "source", SOURCE, true);
  if (/^(?:dashboard|connector-suggestion)(?:\s*:|$)/i.test(source.trim())) {
    throw new UserError("source is reserved for Ideas capture");
  }
  const row = {
    title: str(b.title, "title", TITLE, true),
    summary: str(b.summary, "summary", SUMMARY),
    source,
    event: str(b.event, "event", SOURCE, true),
    episode: str(b.episode, "episode", SOURCE, true),
    at: integer(b.at, "timestamp", 0, at),
    attribution: choice(b.attribution, IDEA_ATTRIBUTIONS, "attribution"),
  };
  captureInput(row, at);
  return row;
}

export function registerIdeaRoutes(on: OwnerRouteRegistrar) {
  type Handler = (value: unknown, deps: OwnerDeps, steppedUp: boolean) => Promise<unknown>;
  const post = (path: string, handler: Handler, { stepup = false, max = BODY_BYTES } = {}) =>
    on("POST", `/ideas/${path}`, async ({ req, deps, s }) => handler(await readJson(req, max), deps, !!s?.stepupFresh), { raw: true, stepup });

  on("GET", "/ideas/access", ({ deps }) => getIdeaAccess(deps.db));
  post("access/enabled", async (value, { db, clock }, steppedUp) => {
    const enabled = bool(record(value, ["enabled"]).enabled, "enabled");
    if (enabled && !steppedUp) throw new UserError("confirm with your passkey to turn on Ideas", "needs_stepup");
    await setIdeaAccessEnabled(db, enabled, clock);
    return { enabled };
  });
  post("access/grant", async (value, { db, clock }, steppedUp) => {
    const b = record(value, ["gid", "capture", "search"]);
    const gid = id(b.gid, "connector credential"), capture = bool(b.capture, "capture"), search = bool(b.search, "search");
    if ((capture || search) && !steppedUp) throw new UserError("confirm with your passkey to grant Ideas access", "needs_stepup");
    await setIdeaGrantAccess(db, gid, { capture, search }, clock);
    return { capture, search };
  });

  post("access/autonomous", async (value, { db, clock }, steppedUp) => {
    const b = record(value, ["gid", "capture", "history"]);
    const gid = id(b.gid, "connector credential"), capture = bool(b.capture, "capture"), history = bool(b.history, "history");
    await setAutonomousIdeaAccess(db, gid, { capture, history }, steppedUp, clock);
    return { capture, history };
  });
  post("automatic/list", async (value, { db }) => {
    const p = page(record(value, ["limit", "offset"]));
    const { rows: items, next } = paged(await listAutonomousIdeas(db, { ...p, limit: p.limit + 1 }), p);
    return { items, next };
  });

  post("search", async (value, { db, clock }) => {
    const b = record(value, ["intent", "query", "offset", "limit"]), p = page(b);
    const intent = choice(b.intent, IDEA_INTENTS, "search mode"), query = str(b.query, "query", QUERY);
    const rows = await searchIdeas(db, { intent, query, offset: p.offset, limit: p.limit + 1 }, clock);
    return paged(rows, p);
  });
  post("detail", async (value, { db }) => {
    const ideaId = id(record(value, ["id"]).id);
    const [idea, shares] = await Promise.all([getIdea(db, ideaId), listIdeaShares(db, ideaId)]);
    if (!idea) throw new UserError("no such idea", "not_found");
    return { idea, shares };
  });

  post("capture", async (value, deps) => {
    const b = record(value, ["title", "summary", "idea_id", "retry_key", "separate_discussion", "endorsement"]);
    const ideaId = b.idea_id === undefined ? undefined : id(b.idea_id);
    const separate = b.separate_discussion === undefined ? false : bool(b.separate_discussion, "separate discussion");
    const endorsed = b.endorsement === undefined ? false : bool(b.endorsement, "endorsement");
    if (endorsed && !ideaId) throw new UserError("choose an existing idea to endorse");
    const event = b.retry_key === undefined ? randomId() : id(b.retry_key, "retry key");
    const result = await captureIdea(deps.db, {
      title: str(b.title, "title", TITLE, true), summary: str(b.summary, "summary", SUMMARY),
      source: "dashboard", event, episode: separate ? `dashboard:${event}` : ideaId ? undefined : "dashboard:initial",
      idea_id: ideaId, attribution: endorsed ? "endorsed" : "user",
    }, deps.clock, { requireEnabled: true });
    await auditOwner(deps, "capture", { append: !!ideaId, duplicate: result.duplicate });
    return result;
  });
  post("edit", async (value, deps) => {
    const b = record(value, ["id", "title", "summary", "constraint", "revisit", "suppressed", "status"]);
    if (Object.keys(b).length < 2) throw new UserError("provide a correction");
    const patch: IdeaPatch = {};
    if (b.title !== undefined) patch.title = str(b.title, "title", TITLE, true);
    if (b.summary !== undefined) patch.summary = str(b.summary, "summary", SUMMARY);
    if (b.constraint !== undefined) patch.constraint = str(b.constraint, "constraint", NOTE);
    if (b.revisit !== undefined) patch.revisit = str(b.revisit, "revisit condition", NOTE);
    if (b.suppressed !== undefined) patch.suppressed = bool(b.suppressed, "suppressed");
    if (b.status !== undefined) patch.status = choice(b.status, IDEA_STATUSES, "status");
    await editIdea(deps.db, id(b.id), patch, deps.clock);
    await auditOwner(deps, "edit");
    return { saved: true };
  });
  post("delete", async (value, deps) => {
    const result = await deleteIdea(deps.db, id(record(value, ["id"]).id), deps.clock);
    if (result.deleted) await auditOwner(deps, "delete");
    return result;
  }, { stepup: true });
  post("merge", async (value, deps) => {
    const b = record(value, ["target_id", "other_id"]);
    await mergeIdeas(deps.db, id(b.target_id), id(b.other_id), deps.clock);
    await auditOwner(deps, "merge");
    return { merged: true };
  }, { stepup: true });
  post("split", async (value, deps) => {
    const b = record(value, ["id", "evidence_id"]);
    const result = await splitIdea(deps.db, id(b.id), id(b.evidence_id, "evidence id"), deps.clock);
    await auditOwner(deps, "split");
    return result;
  }, { stepup: true });

  post("suggestions/list", async (value, { db }) => {
    const p = page(record(value, ["limit", "offset"]));
    const rows = await listIdeaSuggestions(db, { limit: p.limit + 1, offset: p.offset });
    const pub = await publicIds(db, rows.map((row) => row.agent_id));
    return paged(rows.map((row) => ({ ...row, agent_id: pub(row.agent_id) })), p);
  });
  post("suggestions/accept", async (value, { db, clock }) => {
    const b = record(value, ["id", "idea_id"]);
    return acceptIdeaSuggestion(db, id(b.id, "suggestion id"), b.idea_id === undefined ? undefined : id(b.idea_id), clock);
  });
  post("suggestions/dismiss", async (value, { db, clock }) => {
    await dismissIdeaSuggestion(db, id(record(value, ["id"]).id, "suggestion id"), clock);
    return { dismissed: true };
  });

  post("share", async (value, { db, clock }) => {
    const b = record(value, ["id", "gid", "title", "summary"]);
    await shareIdea(db, id(b.id), id(b.gid, "connector credential"), {
      title: str(b.title, "share title", SHARE_TITLE, true), summary: str(b.summary, "share summary", SHARE_SUMMARY),
    }, clock);
    return { shared: true };
  }, { stepup: true });
  post("unshare", async (value, { db, clock }) => {
    const b = record(value, ["id", "gid"]);
    await unshareIdea(db, id(b.id), id(b.gid, "connector credential"), clock);
    return { revoked: true };
  });

  post("import", async (value, deps) => {
    const b = record(value, ["confirmed", "records"]);
    if (b.confirmed !== true) throw new UserError("confirm that you reviewed the selected records");
    if (!Array.isArray(b.records) || !b.records.length || b.records.length > IMPORT_BATCH) {
      throw new UserError(`send between 1 and ${IMPORT_BATCH} reviewed records`);
    }
    // Validate the whole batch before any write. Each subsequent commit carries a stable source-event key.
    const at = (deps.clock ?? now)();
    const records = b.records.map((row, index) => {
      try { return importRecord(row, at); }
      catch (error) {
        if (!(error instanceof UserError)) throw error;
        throw new UserError(`record ${index + 1}: ${error.message}`);
      }
    });
    if (!await ideaArchiveEnabled(deps.db)) throw new UserError("turn on Ideas to import records", "conflict");
    type Outcome = "saved" | "duplicate" | "deleted" | "failed";
    const counts = { saved: 0, duplicate: 0, deleted: 0, failed: 0 };
    const results: { outcome: Outcome; issue?: string }[] = [];
    for (const row of records) {
      try {
        const result = await captureIdea(deps.db, row, deps.clock, { requireEnabled: true });
        const outcome = result.id === null ? "deleted" : result.duplicate ? "duplicate" : "saved";
        counts[outcome]++;
        results.push({ outcome });
      } catch (error) {
        counts.failed++;
        results.push({ outcome: "failed", issue: error instanceof UserError ? error.message : "Could not save this record. Try again." });
      }
    }
    await auditOwner(deps, "import", counts);
    return { results, counts };
  }, { max: IMPORT_BYTES });
}
