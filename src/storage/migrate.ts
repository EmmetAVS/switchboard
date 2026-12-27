// Forward-only migrations, applied by the Worker itself on the first request after a deploy (DESIGN D-01).
// Checked once per isolate: after the first success a module-level flag short-circuits, and concurrent first
// requests in one isolate share a single in-flight check instead of each querying D1.
import { Sql, splitStatements } from "./sql";
import m0001 from "../../migrations/0001_init.sql";
import m0002 from "../../migrations/0002_threads_mail.sql";
import m0003 from "../../migrations/0003_notes_approvals.sql";
import m0004 from "../../migrations/0004_tasks.sql";
import m0005 from "../../migrations/0005_owner.sql";
import m0006 from "../../migrations/0006_indexes.sql";
import m0007 from "../../migrations/0007_docs.sql";
import m0008 from "../../migrations/0008_graph.sql";
import m0009 from "../../migrations/0009_consent_resource.sql";
import m0010 from "../../migrations/0010_owner_email.sql";
import m0011 from "../../migrations/0011_other_accounts.sql";
import m0012 from "../../migrations/0012_warning_acks.sql";
import m0013 from "../../migrations/0013_display_names.sql";
import m0014 from "../../migrations/0014_provider_scoped_ids.sql";
import m0015 from "../../migrations/0015_agent_roles.sql";
import m0016 from "../../migrations/0016_floor_vouch.sql";
import m0017 from "../../migrations/0017_owner_requests.sql";
import m0018 from "../../migrations/0018_communication.sql";
import m0019 from "../../migrations/0019_thread_search_order.sql";
import m0020 from "../../migrations/0020_setup_root_check.sql";
import m0021 from "../../migrations/0021_ideas.sql";
import m0022 from "../../migrations/0022_idea_access.sql";
import m0023 from "../../migrations/0023_idea_observations.sql";
import m0024 from "../../migrations/0024_idea_autonomous_access.sql";

export const MIGRATIONS: { version: number; sql: string }[] = [{ version: 1, sql: m0001 }, { version: 2, sql: m0002 }, { version: 3, sql: m0003 }, { version: 4, sql: m0004 }, { version: 5, sql: m0005 }, { version: 6, sql: m0006 }, { version: 7, sql: m0007 }, { version: 8, sql: m0008 }, { version: 9, sql: m0009 }, { version: 10, sql: m0010 }, { version: 11, sql: m0011 }, { version: 12, sql: m0012 }, { version: 13, sql: m0013 }, { version: 14, sql: m0014 }, { version: 15, sql: m0015 }, { version: 16, sql: m0016 }, { version: 17, sql: m0017 }, { version: 18, sql: m0018 }, { version: 19, sql: m0019 }, { version: 20, sql: m0020 }, { version: 21, sql: m0021 }, { version: 22, sql: m0022 }, { version: 23, sql: m0023 }, { version: 24, sql: m0024 }];
export const LATEST = MIGRATIONS[MIGRATIONS.length - 1].version;

let schemaCurrent = false;
let inFlight: Promise<number> | null = null;

export function migrate(db: Sql, now = Date.now()): Promise<number> {
  if (schemaCurrent) return Promise.resolve(LATEST);
  if (!inFlight) inFlight = apply(db, now).then((v) => { schemaCurrent = v >= LATEST; return v; }).finally(() => { inFlight = null; });
  return inFlight;
}

async function apply(db: Sql, now: number): Promise<number> {
  await db.run("CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)");
  const row = await db.first<{ v: number | null }>("SELECT MAX(version) AS v FROM schema_version");
  let current = row?.v ?? 0;
  for (const m of MIGRATIONS) {
    if (m.version <= current) continue;
    const stmts = splitStatements(m.sql).filter((s) => !/^CREATE TABLE IF NOT EXISTS schema_version/i.test(s));
    // One batch = one transaction: a migration lands whole or not at all. A concurrent isolate that lost the
    // race fails on the schema_version primary key and rolls back.
    try {
      await db.batch([...stmts.map((sql) => ({ sql })), { sql: "INSERT INTO schema_version (version, applied_at) VALUES (?, ?)", params: [m.version, now] }]);
    } catch (e) {
      const again = await db.first<{ v: number | null }>("SELECT MAX(version) AS v FROM schema_version");
      if ((again?.v ?? 0) < m.version) throw e;   // a real failure, not a lost race
    }
    current = m.version;
  }
  return current;
}

/** Tests only: forget the per-isolate flag. */
export function resetMigrationCache() { schemaCurrent = false; inFlight = null; }
