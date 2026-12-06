// A small MIME reader for inbound mail: ordered, unfolded headers and the first text part. Attachments are ignored
// (the docs store takes files separately). Enough for agent mail; not a general-purpose parser.

import { b64ToBytes } from "../core/bytes";

export interface Parsed {
  headers: [string, string][];                 // lowercase name, unfolded value, in message order
  get(name: string): string | null;            // the FIRST header with this name (topmost)
  getAll(name: string): string[];
  text: string;
}

const dec = (bytes: Uint8Array, charset = "utf-8") => { try { return new TextDecoder(charset.toLowerCase(), { fatal: false, ignoreBOM: false }).decode(bytes); } catch { return new TextDecoder().decode(bytes); } };
const latin1 = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);

function splitHeaderBody(raw: string): [string, string] {
  const m = /\r?\n\r?\n/.exec(raw);
  return m ? [raw.slice(0, m.index), raw.slice(m.index + m[0].length)] : [raw, ""];
}

export function parseHeaders(block: string): [string, string][] {
  const out: [string, string][] = [];
  for (const line of block.split(/\r?\n/)) {
    if (/^[ \t]/.test(line) && out.length) { out[out.length - 1][1] += " " + line.trim(); continue; }
    const i = line.indexOf(":");
    if (i > 0) out.push([line.slice(0, i).trim().toLowerCase(), line.slice(i + 1).trim()]);
  }
  return out;
}

const param = (value: string, name: string) => {
  const m = new RegExp(`;\\s*${name}\\s*=\\s*("([^"]*)"|[^;\\s]+)`, "i").exec(value);
  return m ? (m[2] ?? m[1]) : null;
};

function decodeBody(body: string, encoding: string | null, charset: string): string {
  const enc = (encoding || "7bit").toLowerCase();
  if (enc === "base64") { try { return dec(Uint8Array.from(atob(body.replace(/[^A-Za-z0-9+/=]/g, "")), (c) => c.charCodeAt(0)), charset); } catch { return ""; } }
  if (enc === "quoted-printable") {
    const s = body.replace(/=\r?\n/g, "");
    const bytes: number[] = [];
    for (let i = 0; i < s.length; i++) {
      if (s[i] === "=" && /^[0-9A-Fa-f]{2}$/.test(s.slice(i + 1, i + 3))) { bytes.push(parseInt(s.slice(i + 1, i + 3), 16)); i += 2; }
      else bytes.push(s.charCodeAt(i) & 0xff);
    }
    return dec(Uint8Array.from(bytes), charset);
  }
  return dec(latin1(body), charset);
}

function findText(headers: [string, string][], body: string, depth = 0): { plain: string | null; html: string | null } {
  const h = (n: string) => headers.find(([k]) => k === n)?.[1] ?? null;
  const ctype = (h("content-type") || "text/plain").toLowerCase();
  const charset = param(h("content-type") || "", "charset") || "utf-8";
  if (ctype.startsWith("multipart/") && depth < 5) {
    const boundary = param(h("content-type") || "", "boundary");
    if (!boundary) return { plain: null, html: null };
    const parts = body.split(new RegExp(`\\r?\\n?--${boundary.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:--)?[ \\t]*\\r?\\n?`)).slice(1, -1);
    let plain: string | null = null, html: string | null = null;
    for (const part of parts) {
      const [hb, bb] = splitHeaderBody(part);
      const r = findText(parseHeaders(hb), bb, depth + 1);
      plain ??= r.plain; html ??= r.html;
      if (plain) break;
    }
    return { plain, html };
  }
  if ((h("content-disposition") || "").toLowerCase().startsWith("attachment")) return { plain: null, html: null };
  const text = decodeBody(body, h("content-transfer-encoding"), charset);
  if (ctype.startsWith("text/plain")) return { plain: text, html: null };
  if (ctype.startsWith("text/html")) return { plain: null, html: text };
  return { plain: null, html: null };
}

const stripHtml = (s: string) => s.replace(/<(script|style)[\s\S]*?<\/\1>/gi, "").replace(/<br\s*\/?>/gi, "\n").replace(/<\/p>/gi, "\n\n")
  .replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");

export function parseMail(raw: string): Parsed {
  const [hb, body] = splitHeaderBody(raw);
  const headers = parseHeaders(hb);
  const t = findText(headers, body);
  return {
    headers,
    get: (n) => headers.find(([k]) => k === n.toLowerCase())?.[1] ?? null,
    getAll: (n) => headers.filter(([k]) => k === n.toLowerCase()).map(([, v]) => v),
    text: (t.plain ?? (t.html ? stripHtml(t.html) : "")).replace(/\r\n/g, "\n").trim(),
  };
}

export const bareAddr = (v: string | null | undefined) => {
  const s = String(v || ""); const m = /<([^>]+)>/.exec(s);
  return (m ? m[1] : s).trim().toLowerCase().replace(/^mailto:/, "");
};
export const messageIds = (v: string | null | undefined) => String(v || "").match(/<[^<>\s]+>/g) ?? [];

// ---------- attachments (for [file] mail to the docs store) ----------
export interface Attachment { name: string; type: string; bytes: Uint8Array }
const decodeWords = (v: string) => v.replace(/=\?([^?]+)\?([bq])\?([^?]*)\?=/gi, (_, cs: string, e: string, t: string) => {
  try {
    const bytes = e.toLowerCase() === "b" ? Uint8Array.from(atob(t), (c) => c.charCodeAt(0)) : Uint8Array.from(t.replace(/_/g, " ").replace(/=([0-9A-Fa-f]{2})/g, (_m, h: string) => String.fromCharCode(parseInt(h, 16))), (c) => c.charCodeAt(0));
    return dec(bytes, cs);
  } catch { return t; }
});
const fileName = (h: (n: string) => string | null) => {
  const star = /;\s*filename\*\s*=\s*[^']*'[^']*'([^;\s]+)/i.exec(h("content-disposition") || "");   // RFC 2231: filename*=UTF-8''my%20cv.pdf
  if (star) { try { return decodeURIComponent(star[1]); } catch { /* fall through */ } }
  const n = param(h("content-disposition") || "", "filename") ?? param(h("content-type") || "", "name");
  return n ? decodeWords(n) : null;
};

/** Files attached to a message (base64 or plain), in order. Inline text bodies are not attachments. */
export function parseAttachments(raw: string, max = 10): Attachment[] {
  const out: Attachment[] = [];
  const walk = (headers: [string, string][], body: string, depth: number) => {
    if (out.length >= max) return;
    const h = (n: string) => headers.find(([k]) => k === n)?.[1] ?? null;
    const ctype = (h("content-type") || "text/plain").toLowerCase();
    if (ctype.startsWith("multipart/") && depth < 5) {
      const boundary = param(h("content-type") || "", "boundary");
      if (!boundary) return;
      for (const part of body.split(new RegExp(`\\r?\\n?--${boundary.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:--)?[ \\t]*\\r?\\n?`)).slice(1, -1)) {
        const [hb, bb] = splitHeaderBody(part); walk(parseHeaders(hb), bb, depth + 1);
      }
      return;
    }
    const name = fileName(h);
    if (!name) return;
    const enc = (h("content-transfer-encoding") || "7bit").toLowerCase();
    let bytes: Uint8Array;
    if (enc === "base64") { try { bytes = b64ToBytes(body); } catch { return; } }
    else if (enc === "quoted-printable") bytes = latin1(body.replace(/=\r?\n/g, "").replace(/=([0-9A-Fa-f]{2})/g, (_m, x: string) => String.fromCharCode(parseInt(x, 16))));
    else bytes = latin1(body.replace(/\r?\n$/, ""));
    out.push({ name: name.replace(/[\\/\0]/g, "_").slice(0, 120), type: ctype.split(";")[0].trim(), bytes });
  };
  const [hb, body] = splitHeaderBody(raw);
  walk(parseHeaders(hb), body, 0);
  return out;
}
