// The nightly export (DESIGN D-14): "always leave with your data". Every night the whole database (minus credentials) is
// written to R2 as JSON Lines under export/<day>/, so leaving never depends on D1's own export, and Time Travel (7 days on
// Free) is not the only copy. Each day's folder is complete on its own.
//
// Sized for Workers Free (10 ms CPU per cron run, DESIGN D-04): the work is cut into slices, at most ONE slice per cron run
// (a few D1 queries and one R2 put), carried across runs by a cursor kept in D1. A run that already has heavier work
// (a task lease to requeue, a document to extract) skips the export, which just continues on the next run.
// The cron runs every 5 minutes, so a typical night takes well under an hour; a large audit log takes longer, never a failed night.
import type { Sql, Stmt } from "../storage/sql";
import type { DocsBucket } from "./docs";
import { auditStmt } from "./audit";

export const STATE_KEY = "export:state", KEEP_DAYS = 14, START_HOUR_UTC = 10 /* 02:00 Pacific */, STALE_MS = 48 * 3600_000, MAX_QUERIES_PER_TICK = 3;
export const FORMAT = "switchboard-export-1";

/** Tables written to the export, with the columns that order them (their primary key) and the rows per slice (smaller where rows can be large). */
export const EXPORT_TABLES: { t: string; pk: string[]; limit: number }[] = [
  { t: "schema_version", pk: ["version"], limit: 200 },
  { t: "switches", pk: ["key"], limit: 300 },
  { t: "warning_acks", pk: ["ref"], limit: 500 },
  { t: "accounts", pk: ["id"], limit: 300 },
  { t: "agents", pk: ["id"], limit: 300 },
  { t: "agent_quotas", pk: ["agent_id"], limit: 300 },
  { t: "agent_ids", pk: ["id"], limit: 500 },        // every id form ever valid -> agent (D-25): an exit must keep old addresses and ids working
  { t: "identity_aliases", pk: ["identity"], limit: 300 },
  { t: "grants", pk: ["gid"], limit: 300 },
  { t: "wakes", pk: ["id"], limit: 300 },
  { t: "mail_addresses", pk: ["addr"], limit: 300 },
  { t: "notes", pk: ["path"], limit: 100 },
  { t: "note_links", pk: ["from_path", "to_name"], limit: 500 },
  { t: "entries", pk: ["id"], limit: 40 },
  { t: "threads", pk: ["id"], limit: 200 },
  { t: "thread_reads", pk: ["thread_id", "reader"], limit: 500 },
  { t: "messages", pk: ["thread_id", "seq"], limit: 20 },
  { t: "docs", pk: ["slug"], limit: 300 },
  { t: "doc_versions", pk: ["slug", "version"], limit: 200 },
  { t: "doc_texts", pk: ["slug", "version"], limit: 2 },
  { t: "doc_links", pk: ["slug", "note_path"], limit: 500 },
  { t: "tasks", pk: ["id"], limit: 60 },
  { t: "task_allow", pk: ["subject", "pattern"], limit: 500 },
  { t: "runs", pk: ["id"], limit: 100 },
  { t: "approvals", pk: ["id"], limit: 100 },
  { t: "owner_requests", pk: ["id"], limit: 20 },
  { t: "outbox", pk: ["id"], limit: 40 },
  { t: "quarantine", pk: ["id"], limit: 80 },
  { t: "audit", pk: ["id"], limit: 300 },
  { t: "communication_requests", pk: ["id"], limit: 150 },
];
/** Tables that are NOT exported, and why. A test fails when a table is in neither list, so every new table forces a decision. */
export const EXPORT_EXCLUDED: Record<string, string> = {
  thread_search_order: "derived from threads and messages; a fresh install rebuilds it as those records load",
  secrets: "encrypted wake tokens and keys: re-enter them (they are bound to this install's setup secret)",
  oauth_kv: "OAuth clients and tokens: connectors are authorized again after a move",
  owner_passkeys: "passkeys are bound to the address of this install",
  recovery_codes: "credentials", owner_sessions: "credentials", owner_challenges: "transient sign-in state",
  mcp_sessions: "transient", oauth_pending: "transient", connect_intents: "transient",
  secrets_root: "the install's generated encryption key: never exported, downloaded or returned by any API",
  setup_root_check: "a verifier bound to the install's Worker secret, kept out of data exports",
  owner_codes: "one-time sign-in codes (hashed)", recovery_requests: "sign-in recovery state (hashed tokens)",
  ideas: "private owner archive, outside the automated R2 export",
  idea_identities: "private archive identity index",
  idea_evidence: "private source evidence and provenance",
  idea_edits: "private owner correction history",
  idea_autonomous_evidence: "private connector capture provenance",
  idea_autonomous_tombstones: "private archive deletion and automatic replay state",
  idea_tombstones: "private archive deletion and import replay state",
  idea_grant_access: "owner-authorized access for this installation's connector credentials",
  idea_autonomous_access: "private autonomous capture and historical search grants",
  idea_suggestions: "unverified submissions in the private archive inbox",
  idea_suggestion_retries: "private archive inbox replay state",
  idea_share_cards: "owner-written cards scoped to this installation's connector credentials",
};

export interface ExportState {
  day: string; ti: number; after: (string | number | null)[] | null; seq: number; started_at: number; finished_at?: number;
  counts: Record<string, { rows: number; files: number }>; requested?: boolean; error?: string;
}
/** One statement for the cron's own batch: the state, read at no extra round trip. */
export const exportStateStmt = (): Stmt => ({ sql: `SELECT value FROM switches WHERE key = '${STATE_KEY}'` });
const dayOf = (t: number) => new Date(t).toISOString().slice(0, 10);
const saveState = (db: Sql, st: ExportState, t: number) => db.run("INSERT INTO switches (key, value, at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, at = excluded.at", STATE_KEY, JSON.stringify(st), t);

/** Starts an export now (the owner's "export now"); the next cron run does the first slice. */
export async function requestExport(db: Sql, t: number) {
  const prev = await readState(db);
  if (prev && !prev.finished_at && !prev.requested && t - prev.started_at < STALE_MS) return { state: "already running", day: prev.day };
  await saveState(db, fresh(t, true), t);
  await db.batch([auditStmt({ actor: "owner", action: "export_requested", decision: "allow" }, t)]);
  return { state: "started", day: dayOf(t) };
}
const fresh = (t: number, requested = false): ExportState => ({ day: dayOf(t), ti: 0, after: null, seq: 0, started_at: t, counts: {}, ...(requested ? { requested: true } : {}) });
export async function readState(db: Sql): Promise<ExportState | null> {
  const r = await db.first<{ value: string }>(`SELECT value FROM switches WHERE key = '${STATE_KEY}'`);
  try { return r ? JSON.parse(r.value) : null; } catch { return null; }
}

/** The ordering test for the next slice: rows strictly after the last one exported, by primary key. */
const afterSql = (pk: string[]) => `(${pk.map((c) => `"${c}"`).join(", ")}) > (${pk.map(() => "?").join(", ")})`;

/**
 * One cron run's share of the export. `raw` is the state row read by the cron's own batch (undefined = none). Returns what it did.
 * Never throws for an export problem: the error is kept in the state (shown on the dashboard) and tried again next run.
 */
export async function exportTick(deps: { db: Sql; bucket: DocsBucket | null | undefined; clock?: () => number }, raw: string | undefined): Promise<{ did: string; queries: number }> {
  const t = (deps.clock ?? Date.now)(), { db, bucket } = deps;
  if (!bucket) return { did: "no bucket", queries: 0 };
  let st: ExportState | null = null;
  try { st = raw ? JSON.parse(raw) : null; } catch { st = null; }
  const hour = new Date(t).getUTCHours();
  if (st && st.finished_at && !st.requested && st.day === dayOf(t)) return { did: "done for today", queries: 0 };
  const stale = !!st && !st.finished_at && t - st.started_at > STALE_MS;
  if (!st || stale || (st.finished_at && st.day !== dayOf(t) && hour >= START_HOUR_UTC) || (st.finished_at && st.requested)) {
    if (!st && hour < START_HOUR_UTC) return { did: "waiting for the night", queries: 0 };
    if (st && st.finished_at && !st.requested && hour < START_HOUR_UTC) return { did: "waiting for the night", queries: 0 };
    st = fresh(t, false);
  } else if (st.finished_at) return { did: "waiting for the night", queries: 0 };
  delete st.requested; delete st.error;

  let queries = 0, did = "idle";
  try {
    while (st.ti < EXPORT_TABLES.length && queries < MAX_QUERIES_PER_TICK) {
      const spec = EXPORT_TABLES[st.ti];
      const rows = await db.all<Record<string, unknown>>(
        `SELECT * FROM "${spec.t}" ${st.after ? `WHERE ${afterSql(spec.pk)}` : ""} ORDER BY ${spec.pk.map((c) => `"${c}"`).join(", ")} LIMIT ?`, ...(st.after ?? []), spec.limit);
      queries++;
      if (!rows.length) { st.ti++; st.after = null; continue; }
      const key = `export/${st.day}/${String(st.seq).padStart(5, "0")}-${spec.t}.jsonl`;
      await bucket.put(key, rows.map((r) => JSON.stringify({ t: spec.t, r })).join("\n") + "\n", { httpMetadata: { contentType: "application/x-ndjson" } });
      const c = (st.counts[spec.t] ??= { rows: 0, files: 0 }); c.rows += rows.length; c.files++; st.seq++;
      if (rows.length < spec.limit) { st.ti++; st.after = null; } else st.after = spec.pk.map((p) => rows[rows.length - 1][p] as string | number | null);
      did = `slice of ${spec.t}`; break;   // one R2 put per run
    }
    if (st.ti >= EXPORT_TABLES.length) {
      st.finished_at = t;
      const manifest = { format: FORMAT, day: st.day, started_at: st.started_at, finished_at: t,
        tables: Object.fromEntries(EXPORT_TABLES.map((s) => [s.t, { pk: s.pk, rows: st!.counts[s.t]?.rows ?? 0, files: st!.counts[s.t]?.files ?? 0 }])), excluded: EXPORT_EXCLUDED,
        note: "One JSON object per line: {\"t\": table, \"r\": row}. Document files are not copied here: they stay in the docs bucket under the keys in doc_versions.r2_key. scripts/export-to-sqlite.mjs turns this folder into a SQLite file." };
      await bucket.put(`export/${st.day}/MANIFEST.json`, JSON.stringify(manifest, null, 1), { httpMetadata: { contentType: "application/json" } });
      did = "finished"; await retain(bucket, st.day);
    }
  } catch (e) { st.error = String((e as Error)?.message ?? e).slice(0, 200); did = "error"; }
  await saveState(db, st, t); queries++;
  return { did, queries };
}

/** Keeps the newest KEEP_DAYS day folders. Runs once, on the run that finishes an export. */
async function retain(bucket: DocsBucket, today: string) {
  const days = new Set<string>();
  for (let cursor: string | undefined, n = 0; n < 5; n++) {
    const l: any = await bucket.list({ prefix: "export/", delimiter: "/", cursor, limit: 1000 });
    for (const p of l.delimitedPrefixes ?? []) { const m = /^export\/(\d{4}-\d{2}-\d{2})\/$/.exec(p); if (m) days.add(m[1]); }
    if (!l.truncated) break; cursor = l.cursor;
  }
  days.add(today);
  const drop = [...days].sort().reverse().slice(KEEP_DAYS);
  for (const d of drop) {
    for (let cursor: string | undefined, n = 0; n < 20; n++) {
      const l: any = await bucket.list({ prefix: `export/${d}/`, cursor, limit: 1000 });
      if (l.objects.length) await (bucket as any).delete(l.objects.map((o: { key: string }) => o.key));
      if (!l.truncated) break; cursor = l.cursor;
    }
  }
}

/** For the dashboard: the export days kept, and each day's files. */
export async function listExports(bucket: DocsBucket) {
  const days: string[] = [];
  for (let cursor: string | undefined, n = 0; n < 5; n++) {
    const l: any = await bucket.list({ prefix: "export/", delimiter: "/", cursor, limit: 1000 });
    for (const p of l.delimitedPrefixes ?? []) { const m = /^export\/(\d{4}-\d{2}-\d{2})\/$/.exec(p); if (m) days.push(m[1]); }
    if (!l.truncated) break; cursor = l.cursor;
  }
  return days.sort().reverse();
}
export async function listExportFiles(bucket: DocsBucket, day: string) {
  const out: { name: string; size: number }[] = [];
  for (let cursor: string | undefined, n = 0; n < 20; n++) {
    const l: any = await bucket.list({ prefix: `export/${day}/`, cursor, limit: 1000 });
    for (const o of l.objects) out.push({ name: o.key.slice(`export/${day}/`.length), size: o.size });
    if (!l.truncated) break; cursor = l.cursor;
  }
  return out;
}
