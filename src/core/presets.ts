// Presets are data (DESIGN D-13). The core reads capabilities from them and never branches on a provider id.
import SHIPPED from "../../presets/index";

export interface Preset {
  id: string; name: string; version: number; status: string;
  connector: { auth: string; dcr: boolean; writes: boolean | string; redirect_uris: string[]; add_steps: string[] };
  wake: null | { kind: "http_fire" | "email"; url_template?: string; prompt_extra?: string; auth?: string; headers?: Record<string, string>; body?: string;
    limits?: Record<string, number>; add_steps: string[] };
  cappable: "per_task_connector" | "none";
  mailbox: unknown;
  open_thread_phrase: string;
  instructions_where?: string;   // one line: where this app keeps standing instructions (shown beside the prompt to send it once)
  quirks: string[];
  // Defaults copied onto each new account; the owner can change them per account afterwards. Presets never suggest a
  // trust level: the owner picks one, recommended by role ("is this your main assistant?"), SETUP-REDESIGN.md B2.
  max_trust?: number;       // the most trust the account may be given (3 if absent)
  stamp_max?: number;       // everything the account writes is stamped at most this level (3 if absent)
  cost?: "free" | "metered";  // free compute is offered prefer_free tasks first ("metered" if absent)
}

export const PRESETS: Record<string, Preset> = Object.fromEntries(
  (SHIPPED as Preset[]).map((p) => [p.id, p]),
);

export function preset(id: string): Preset | null { return PRESETS[id] ?? null; }

/** The fields an "Other" account stores for itself (migration 0011); null on preset accounts. */
export interface OtherFields { display_name?: string | null; connect_kind?: "remote" | "local" | null; wake_kind?: "none" | "email" | "webhook" | null; cappable?: number | null }

/**
 * The capabilities that apply to one account: its preset, or for an "Other" account a preset built from what the owner
 * said about it. The core reads only this, so it still never branches on a provider name.
 */
export function accountPreset(acct: { provider: string } & OtherFields): Preset | null {
  const p = preset(acct.provider);
  if (!p || p.id !== "other") return p;
  const name = acct.display_name || "Other";
  return {
    ...p, name,
    connector: { ...p.connector, redirect_uris: acct.connect_kind === "local" ? ["loopback (RFC 8252)"] : [],
      add_steps: acct.connect_kind === "local"
        ? [`Start ${name} on your computer and give it the connector URL {connector_url}`, "A sign-in page opens: approve it with your passkey"]
        : p.connector.add_steps.map((s) => s.replace("{name}", name)) },
    wake: acct.wake_kind === "webhook" ? { kind: "http_fire", body: "json", add_steps: [`In ${name}, find the URL that starts a run (a webhook or trigger URL) and its token`, "Paste both here"] }
      : acct.wake_kind === "email" ? { kind: "email", add_steps: [`Give ${name}'s mailbox address here; wakes arrive as mail from your relay address`, `Send the prompt below to ${name} once, where it keeps standing instructions (a system prompt, rules or memory): it tells ${name} how to handle Switchboard notifications`] } : null,
    cappable: acct.wake_kind === "webhook" && acct.cappable ? "per_task_connector" : "none",
    mailbox: acct.wake_kind === "email" ? { needs_outside_mail: true } : null,
  };
}

/** "Cursor IDE" -> "cursor-ide": the id part an Other account uses where a preset account uses its preset id. */
export const nameSlug = (name: string) => String(name || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24);
