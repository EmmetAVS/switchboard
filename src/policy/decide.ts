// The enforcement point's brain: a pure function, tested exhaustively (DESIGN D-06, D-17).
import { LEVEL_PERMISSIONS, OWNER_ONLY, TAINT_TOLERANT, Level, Permission, minLevel, isLevel } from "./levels";

export interface PolicyContext {
  accountTrust: Level;            // the account's trust (the most the login can ever do)
  grantCap: Level | null;         // a capped connector's level (D-02), null for the account's own grant
  runCap: Level | null;           // the run's cap when the session checked in to a run
  chain: Level[];                 // trust of every requester in the chain, origin first ([] = the account itself)
  taint: Level;                   // lowest provenance the session has read (phase 1c; 3 = untainted)
}

export type Decision =
  | { decision: "allow"; effective: Level }
  | { decision: "deny"; effective: Level; reason: string }
  | { decision: "needs_approval"; effective: Level; reason: string };

export function effectiveTrust(ctx: PolicyContext): Level {
  return minLevel(ctx.accountTrust, ctx.grantCap, ctx.runCap, ...ctx.chain, ctx.taint);
}
/** The level before taint: what the connector, run and chain allow. */
export function untaintedTrust(ctx: PolicyContext): Level {
  return minLevel(ctx.accountTrust, ctx.grantCap, ctx.runCap, ...ctx.chain);
}

/**
 * allow: the permission is inside the effective level. Agents have no permissions of their own (D-26).
 * needs_approval: the account itself could do it, but a cap, the chain or taint lowered the effective level,
 *   so only a single-use owner approval can lift this one action (phase 1c).
 * deny: owner-only, malformed, or beyond the account altogether. No approval path.
 */
export function decide(ctx: PolicyContext, perm: string): Decision {
  const sane = isLevel(ctx.accountTrust) && (ctx.grantCap === null || isLevel(ctx.grantCap)) &&
    (ctx.runCap === null || isLevel(ctx.runCap)) && ctx.chain.every(isLevel) && isLevel(ctx.taint);
  if (!sane) return { decision: "deny", effective: 1, reason: "invalid policy context" };   // fail closed
  const effective = effectiveTrust(ctx);
  if (OWNER_ONLY.has(perm)) return { decision: "deny", effective, reason: "owner only" };
  if (!(LEVEL_PERMISSIONS[3] as ReadonlySet<string>).has(perm)) return { decision: "deny", effective, reason: "unknown permission" };
  const p = perm as Permission;
  if (LEVEL_PERMISSIONS[effective].has(p)) return { decision: "allow", effective };
  // A taint-tolerant write is judged before taint; it is still stamped with the tainted level (effective).
  if (TAINT_TOLERANT.has(p) && LEVEL_PERMISSIONS[untaintedTrust(ctx)].has(p)) return { decision: "allow", effective };
  if (LEVEL_PERMISSIONS[ctx.accountTrust].has(p)) {
    const why = ctx.grantCap !== null && ctx.grantCap < ctx.accountTrust ? "capped connector"
      : ctx.runCap !== null && ctx.runCap < ctx.accountTrust ? "capped run"
      : ctx.chain.some((c) => c < ctx.accountTrust) ? "lower-trust requester in the chain" : "lower-trust content read in this session";
    return { decision: "needs_approval", effective, reason: `${why}: needs owner` };
  }
  return { decision: "deny", effective, reason: "beyond this account's trust" };
}
