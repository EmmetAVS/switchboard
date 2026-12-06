// Plain-text cleaning for agent-written strings that end up inside lines the switchboard writes itself (D-29).

/** One line: no newlines, control characters or direction overrides, so a title can't add or reorder lines in a doorbell or a mail. */
export const oneLine = (s: unknown) => String(s ?? "").replace(/[\u202A-\u202E\u2066-\u2069]/g, "").replace(/[\u0000-\u001F\u007F-\u009F\u2028\u2029]+/g, " ").trim();

/** A short title safe to put in a mail to the owner: one line, no invisible characters, nothing a mail client turns into a link. */
export function mailTitle(s: unknown, max = 60): string {
  const t = oneLine(s).replace(/[\u00AD\u180E\u200B-\u200F\u2060-\u2064\uFEFF\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/gu, "")
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S*/gi, "[link]").replace(/\S+@\S+/g, "[address]").replace(/(?:[\p{L}\p{N}-]+[.\u3002\uFF0E])+\p{L}{2,}(?:[/?#:]\S*)?/gu, "[link]")
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\S*/g, "[link]").replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}
