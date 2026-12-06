// Light text extraction for the docs store, ported from agent-infra. Best effort and bounded: it is only tried on small
// files (EXTRACT_MAX), because a Workers Free request has 10 ms of CPU and a parser that runs out of it kills the
// request. Anything larger, or any file it cannot read, is stored without text; the card then says "text not
// extracted" and the uploader (or a capable agent, with docs_set_text) supplies the text. See DESIGN D-04.

export const TEXT_CAP = 200_000;
export const ALLOWED_EXTS = ["pdf", "docx", "doc", "odt", "rtf", "txt", "md", "csv", "tsv", "json", "html", "htm", "xlsx", "pptx"] as const;
export const CONTENT_TYPES: Record<string, string> = { pdf: "application/pdf", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", doc: "application/msword",
  odt: "application/vnd.oasis.opendocument.text", rtf: "application/rtf", txt: "text/plain", md: "text/markdown", csv: "text/csv", tsv: "text/tab-separated-values", json: "application/json",
  html: "text/html", htm: "text/html", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation" };

/** Largest file, per type, that extraction is attempted on (bytes). Calibrated against the Free CPU limit (DESIGN D-04). */
export const EXTRACT_MAX: Record<string, number> = { txt: 400_000, md: 400_000, csv: 400_000, tsv: 400_000, json: 400_000, html: 150_000, htm: 150_000, rtf: 150_000,
  docx: 150_000, odt: 150_000, pptx: 150_000, xlsx: 150_000, pdf: 150_000 };

export type TextStatus = "ok" | "none" | "too_big" | "unsupported" | "pending" | "extracting";   // pending: stored, extraction queued for the cron

const utf8 = (u8: Uint8Array) => new TextDecoder("utf-8").decode(u8);
const bin2str = (u8: Uint8Array) => { let s = ""; for (let i = 0; i < u8.length; i += 32768) s += String.fromCharCode.apply(null, u8.subarray(i, i + 32768) as unknown as number[]); return s; };
const str2bin = (s: string) => { const u8 = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u8[i] = s.charCodeAt(i) & 255; return u8; };
const xmlText = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");

async function inflate(bytes: Uint8Array, format: "deflate" | "deflate-raw"): Promise<Uint8Array> {
  const ds = new DecompressionStream(format), w = ds.writable.getWriter(); w.write(bytes as BufferSource).catch(() => {}); w.close().catch(() => {});
  return new Uint8Array(await new Response(ds.readable).arrayBuffer());
}

async function zipEntries(u8: Uint8Array, pick: (name: string) => boolean, maxEach = 1_500_000): Promise<{ name: string; data: Uint8Array }[]> {
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength); let e = -1;
  for (let i = u8.length - 22; i >= Math.max(0, u8.length - 70000); i--) if (dv.getUint32(i, true) === 0x06054b50) { e = i; break; }
  if (e < 0) return [];
  const n = dv.getUint16(e + 10, true); let p = dv.getUint32(e + 16, true); const out: { name: string; data: Uint8Array | null }[] = [];
  for (let k = 0; k < n && dv.getUint32(p, true) === 0x02014b50; k++) {
    const method = dv.getUint16(p + 10, true), csize = dv.getUint32(p + 20, true), nlen = dv.getUint16(p + 28, true), xlen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true), lo = dv.getUint32(p + 42, true);
    const name = bin2str(u8.subarray(p + 46, p + 46 + nlen)); p += 46 + nlen + xlen + clen;
    if (!pick(name) || csize > maxEach) continue;
    const start = lo + 30 + dv.getUint16(lo + 26, true) + dv.getUint16(lo + 28, true), raw = u8.subarray(start, start + csize);
    out.push({ name, data: method === 0 ? raw : method === 8 ? await inflate(raw, "deflate-raw") : null });
  }
  return out.filter((x): x is { name: string; data: Uint8Array } => !!x.data);
}

function pdfString(s: string) {
  return s.replace(/\\([nrtbf()\\]|[0-7]{1,3})/g, (_, c: string) => ({ n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", "(": "(", ")": ")", "\\": "\\" } as Record<string, string>)[c] ?? String.fromCharCode(parseInt(c, 8)));
}
async function pdfText(u8: Uint8Array): Promise<string | null> {
  const s = bin2str(u8.subarray(0, Math.min(u8.length, 8 * 1024 * 1024))), parts: string[] = []; let seen = 0, pos = 0;
  while (seen < 400) {
    const a = s.indexOf("stream", pos); if (a < 0) break;
    const b = s.indexOf("endstream", a + 6); if (b < 0) break; pos = b + 9; seen++;
    const head = s.slice(Math.max(0, a - 400), a); if (/\/(Image|XObject|Font|FontFile)/.test(head) && !/\/Contents/.test(head)) continue;
    let data = s.slice(a + 6 + (s[a + 6] === "\r" ? 2 : 1), b);
    if (/\/FlateDecode/.test(head)) {
      let ok: string | null = null; for (const cand of [data.replace(/\r?\n$/, ""), data]) { try { ok = bin2str(await inflate(str2bin(cand), "deflate")); break; } catch { /* try the other cut */ } }
      if (ok === null) continue; data = ok;
    }
    for (const bt of data.matchAll(/BT([\s\S]*?)ET/g)) {
      let line = "";
      for (const t of bt[1].matchAll(/\[((?:\\.|[^\]\\])*)\]\s*TJ|\(((?:\\.|[^\\)])*)\)\s*(?:Tj|'|")|<([0-9A-Fa-f\s]+)>\s*Tj/g)) {
        if (t[1] !== undefined) for (const m of t[1].matchAll(/\(((?:\\.|[^\\)])*)\)|(-?\d+(?:\.\d+)?)/g)) line += m[1] !== undefined ? pdfString(m[1]) : (+m[2] < -200 ? " " : "");
        else if (t[2] !== undefined) line += pdfString(t[2]);
        else { const hx = t[3].replace(/\s+/g, ""); if (hx.length % 2 === 0) { const d = str2bin(hx.match(/../g)!.map((h) => String.fromCharCode(parseInt(h, 16))).join("")); if (d.every((c) => c === 9 || c === 10 || (c >= 32 && c < 127))) line += bin2str(d); } }
        line += " ";
      }
      if (line.trim()) parts.push(line.trim());
    }
  }
  const text = parts.join("\n").replace(/[ \t]+/g, " ").trim();
  return text.length >= 20 && (text.match(/[A-Za-z]/g) || []).length / text.length > 0.5 ? text : null;
}

/** Text of a file, or a reason there is none. Never throws, never reads past EXTRACT_MAX. */
export async function extractText(ext: string, u8: Uint8Array): Promise<{ status: TextStatus; text: string | null }> {
  if (ext === "doc") return { status: "unsupported", text: null };
  const max = EXTRACT_MAX[ext];
  if (!max) return { status: "unsupported", text: null };
  if (u8.length > max) return { status: "too_big", text: null };
  try {
    let t: string | null = null;
    if (["txt", "md", "csv", "tsv", "json"].includes(ext)) t = utf8(u8);
    else if (ext === "html" || ext === "htm") t = xmlText(utf8(u8).replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ").replace(/<br\s*\/?>|<\/(p|div|li|h\d|tr)>/gi, "\n").replace(/<[^>]+>/g, " "));
    else if (ext === "rtf") t = utf8(u8).replace(/\\'[0-9a-f]{2}/gi, " ").replace(/\\[a-z]+-?\d* ?/gi, "").replace(/[{}]/g, "");
    else if (ext === "pdf") t = await pdfText(u8);
    else if (ext === "docx") t = (await zipEntries(u8, (n) => n === "word/document.xml")).map((e) => xmlText(utf8(e.data).replace(/<w:tab\/>/g, "\t").replace(/<w:br\/>|<\/w:p>/g, "\n").replace(/<[^>]+>/g, ""))).join("\n");
    else if (ext === "odt") t = (await zipEntries(u8, (n) => n === "content.xml")).map((e) => xmlText(utf8(e.data).replace(/<\/text:p>|<\/text:h>/g, "\n").replace(/<[^>]+>/g, ""))).join("\n");
    else if (ext === "pptx") t = (await zipEntries(u8, (n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))).map((e) => [...utf8(e.data).matchAll(/<a:t>([^<]*)<\/a:t>/g)].map((m) => xmlText(m[1])).join(" ")).join("\n");
    else if (ext === "xlsx") t = (await zipEntries(u8, (n) => n === "xl/sharedStrings.xml")).map((e) => [...utf8(e.data).matchAll(/<t[^>]*>([^<]*)<\/t>/g)].map((m) => xmlText(m[1])).join("\n")).join("\n");
    t = t && t.replace(/\r/g, "").replace(/\n{3,}/g, "\n\n").trim();
    return t ? { status: "ok", text: t.slice(0, TEXT_CAP) } : { status: "none", text: null };
  } catch { return { status: "none", text: null }; }
}
