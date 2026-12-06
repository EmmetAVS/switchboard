// Agent mail addresses (DESIGN D-09). One routing rule per mail domain is enough: every agent is
// `sb+{agent-id}@{domain}` (plus-addressing, which Email Routing honors on subdomains too, where catch-all rules don't
// exist), and `relay@{domain}` stays its own rule. The agent id is `{name}.{label}.{provider}` (D-25); the pre-D-25 form
// `{name}.{label}` still resolves (core/agent-ids.ts), so an old address keeps reaching the same agent.
export const BASE = "sb";
export const RELAY = "relay";

/** `agentId` is the public (canonical) id: callers pass publicAgentId(agent), never a row key that may be the older form. */
export const agentAddress = (agentId: string, domain: string) => `${BASE}+${agentId}@${domain}`;
export const relayAddress = (domain: string) => `${RELAY}@${domain}`;

export interface Recipient { base: string; tag: string | null }
/** `SB+Main.Label.Claude@domain` -> { base: "sb", tag: "main.label.claude" } (case-insensitive, the first '+' splits). */
export function parseRecipient(to: string): Recipient {
  const local = to.split("@")[0].toLowerCase();
  const i = local.indexOf("+");
  return i < 0 ? { base: local, tag: null } : { base: local.slice(0, i), tag: local.slice(i + 1) || null };
}

/** Preset and guide text names the relay as `{relay}`: fill in this install's real address, or say what to set when there is no mail domain yet. */
export const fillRelay = (text: string, domain: string | null) => text.replaceAll("{relay}", domain ? relayAddress(domain) : "relay@<your agent mail domain>");
