// Who mail may come from and go to. Owner addresses are the owner's own inboxes (verified Cloudflare destinations,
// so sending to them is free on any plan). Account mailboxes are outside agents' own inboxes (Muse).
import type { Sql } from "../storage/sql";
import { auditStmt } from "../core/audit";
import { getAccount, Account } from "../core/registry";
import { Level } from "../policy/levels";
import { now, UserError } from "../core/ids";
import { bareAddr } from "./parse";

const ADDR_RE = /^[^\s@<>()]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/;

/** Owner only. The owner confirms they clicked Cloudflare's verification link for this address. */
export async function addOwnerAddress(db: Sql, addr: string, verified = true) {
  const a = bareAddr(addr);
  if (!ADDR_RE.test(a)) throw new UserError("not an email address");
  await db.batch([
    { sql: "INSERT INTO mail_addresses (addr, kind, account_id, verified_at, created_at) VALUES (?, 'owner', NULL, ?, ?) ON CONFLICT(addr) DO UPDATE SET kind = 'owner', account_id = NULL, verified_at = excluded.verified_at",
      params: [a, verified ? now() : null, now()] },
    auditStmt({ actor: "owner", action: "registry.config", decision: "allow", detail: { owner_address: a } }),
  ]);
}

/** Owner only. Gives an account its own outside mailbox (e.g. Muse's), used for email wakes and relay mail. */
export async function setAccountMailbox(db: Sql, accountId: string, addr: string) {
  const a = bareAddr(addr);
  if (!ADDR_RE.test(a)) throw new UserError("not an email address");
  if (!(await getAccount(db, accountId))) throw new UserError("no such account", "not_found");
  const owner = await db.first("SELECT 1 FROM mail_addresses WHERE addr = ? AND kind = 'owner'", a);
  if (owner) throw new UserError("that is one of the owner's addresses");
  await db.batch([
    { sql: "UPDATE accounts SET mailbox = ? WHERE id = ?", params: [a, accountId] },
    { sql: "INSERT INTO mail_addresses (addr, kind, account_id, verified_at, created_at) VALUES (?, 'account', ?, NULL, ?) ON CONFLICT(addr) DO UPDATE SET kind = 'account', account_id = excluded.account_id",
      params: [a, accountId, now()] },
    auditStmt({ actor: "owner", account_id: accountId, action: "registry.config", decision: "allow", detail: { mailbox: a } }),
  ]);
}

export type Sender = { kind: "owner"; addr: string; trust: Level } | { kind: "account"; addr: string; trust: Level; account: Account };

export async function knownSender(db: Sql, addr: string): Promise<Sender | null> {
  const a = bareAddr(addr);
  const row = await db.first<{ kind: string; account_id: string | null; verified_at: number | null }>("SELECT * FROM mail_addresses WHERE addr = ?", a);
  if (!row) return null;
  if (row.kind === "owner") return { kind: "owner", addr: a, trust: 3 };
  const account = row.account_id ? await getAccount(db, row.account_id) : null;
  return account && account.status === "active" ? { kind: "account", addr: a, trust: account.trust, account } : null;
}

export async function ownerAddress(db: Sql): Promise<string | null> {
  return (await db.first<{ addr: string }>("SELECT addr FROM mail_addresses WHERE kind = 'owner' AND verified_at IS NOT NULL ORDER BY created_at LIMIT 1"))?.addr ?? null;
}
