import { createHash } from "node:crypto";

export const FORMATS = ["chatgpt", "claude", "neutral", "codex-jsonl", "claude-code-jsonl"];
export const MAX_BYTES = 32 * 1024 * 1024;
const MAX_RECORDS = 50_000;
const MAX_CANDIDATES = 5_000;
const MAX_MESSAGE = 16_000;

const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\p{Cs}]/u;
const WRAPPER = /<\/?(?:system(?:-reminder)?|assistant|user|tool(?:_result)?|instructions?)\b|<\|[^\n]{1,80}\|>|^[ \t]*(?:user|human|assistant|system|tool)[ \t]*:/im;
const SENSITIVE = [
  /https?:\/\/|\b[^\s@]{1,64}@[^\s@]{1,253}\.[a-z]{2,}\b|(?:\+?\d[\d(). -]{7,20}\d)/i,
  /\b(?:password|passcode|credential|secret|bearer|api[ _-]?key|private[ _-]?key|access[ _-]?token)\b/i,
  /\b(?:sk|gh[pours]|github_pat|xox[baprs])[-_][A-Za-z0-9_=-]{8,}|\b(?:AKIA|ASIA)[A-Z0-9]{12,}\b|\b[A-Za-z0-9+/=_-]{32,}\b/i,
  /~\/|\/(?:Users|home|var|tmp)\/|[A-Z]:\\/i,
];
const CUES = [
  /^(?:(?:an?|one|another)\s+)?(?:idea|thought)\s*:\s*/i,
  /^what if\s+(?:we|i)\s+/i,
  /^(?:maybe|perhaps)\s+(?:(?:we|i)\s+)?(?:could|can|might)\s+/i,
  /^(?:we|i)\s+(?:could|might)\s+/i,
  /^i wonder if\s+(?:we|i)\s+could\s+/i,
  /^it might be (?:useful|interesting|fun) to\s+/i,
  /^i(?:'ve been| was| am|'m) thinking (?:about|of)\s+/i,
];
const NON_IDEA = [
  /^(?:not|never|no|just|still|try again|do (?:it|that|this)|use (?:it|that|this)|go with)\b/i,
  /^(?:save|archive|remember|record|capture|file|revisit|delete|drop|skip|abandon|reject|forget|cancel|ignore)\b/i,
  /^(?:add|change|fix|check|read|open|update|reset|copy|paste|summarize|translate|re-run|rerun|run|retry|restart|inspect)\s+(?:the\s+)?(?:current\s+|local\s+|latest\s+|today['’]s\s+)?(?:cache|logs?|build logs?|test suite|command|tests?|code|file|pull request|task|response|error|document|script|server|settings)\b/i,
];
const obj = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const ref = (value) => typeof value === "string" && /^[A-Za-z0-9_.:/-]{1,200}$/.test(value);

function digest(...parts) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function occurredAt(value, unit, now) {
  let at;
  if (unit === "seconds" && typeof value === "number") at = Math.floor(value * 1000);
  else if (unit === "millis" && typeof value === "number") at = value;
  else if (unit === "iso" && typeof value === "string" &&
    /^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(value)) {
    const date = value.slice(0, 10);
    const midnight = Date.parse(date);
    if (Number.isFinite(midnight) && new Date(midnight).toISOString().startsWith(date)) at = Date.parse(value);
  }
  return Number.isSafeInteger(at) && at >= 0 && at <= now ? at : null;
}

function candidateTitle(parts) {
  if (!parts.length || parts.some((part) => typeof part !== "string")) return null;
  const message = parts.join("\n");
  if (message.length > MAX_MESSAGE || CONTROL.test(message) || WRAPPER.test(message) ||
    SENSITIVE.some((pattern) => pattern.test(message))) return null;
  // A fence, block quote, list or pasted role label is outside the prose this extractor handles.
  if (/(?:```|~~~)|^\s{0,3}>|^\s*(?:[-*+]\s|\d+[.)]\s)/m.test(message)) return null;
  for (const sentence of message.split(/\r?\n|(?<=[.!?])\s+/u)) {
    const line = sentence.replace(/\s+/gu, " ").trim();
    const cue = CUES.find((pattern) => pattern.test(line))?.exec(line);
    if (!cue) continue;
    const proposal = line.slice(cue[0].length).replace(/[.!?]+$/, "").trim();
    if (proposal.length < 12 || proposal.length > 160 || NON_IDEA.some((pattern) => pattern.test(proposal)) ||
      !/^\p{L}/u.test(proposal) || proposal.split(" ").length < 3 || /["“”<>`]/.test(proposal)) continue;
    return proposal[0].toUpperCase() + proposal.slice(1);
  }
  return null;
}

function json(input, description) {
  try {
    return JSON.parse(input);
  } catch {
    throw new Error(`Invalid JSON in ${description}`);
  }
}

function chatgptMessages(conversation) {
  const { current_node: current, mapping } = conversation;
  if (!obj(mapping) || !ref(current)) return null;
  const branch = [];
  const visited = new Set();
  let node = current;
  while (node !== null) {
    if (!ref(node) || !Object.hasOwn(mapping, node) || visited.has(node) || visited.size >= MAX_RECORDS) return null;
    visited.add(node);
    const row = mapping[node];
    if (!obj(row)) return null;
    branch.push(row);
    node = row.parent;
  }
  return branch.reverse();
}

function plainBlocks(content) {
  return content.filter((block) => obj(block) && block.type === "text").map((block) => block.text);
}

function *exportRows(input, format, omitted) {
  const document = json(input, "export");
  const conversations = format === "neutral" ? document?.conversations : document;
  if (!Array.isArray(conversations)) throw new Error("Invalid conversation export shape");
  if (conversations.length > MAX_RECORDS) throw new Error("Conversation limit exceeded");
  for (const conversation of conversations) {
    if (!obj(conversation)) {
      omitted.invalid++;
      continue;
    }
    if (format === "chatgpt") {
      const id = conversation.conversation_id ?? conversation.id;
      const branch = chatgptMessages(conversation);
      if (!ref(id) || branch === null) {
        omitted.invalid++;
        continue;
      }
      for (const { message } of branch) {
        yield { conversation: id, id: message?.id, role: message?.author?.role,
          time: message?.create_time, unit: "seconds",
          parts: message?.content?.content_type === "text" && Array.isArray(message.content.parts) ? message.content.parts : [],
          ignore: message?.metadata?.is_visually_hidden_from_conversation === true };
      }
    } else if (format === "claude") {
      if (!ref(conversation.uuid) || !Array.isArray(conversation.chat_messages)) {
        omitted.invalid++;
        continue;
      }
      for (const message of conversation.chat_messages) {
        yield { conversation: conversation.uuid, id: message?.uuid, role: message?.sender === "human" ? "user" : undefined,
          time: message?.created_at, unit: "iso",
          parts: Array.isArray(message?.content) && message.content.length > 0 ? plainBlocks(message.content) : [message?.text] };
      }
    } else {
      if (!ref(conversation.id) || !Array.isArray(conversation.messages)) {
        omitted.invalid++;
        continue;
      }
      for (const message of conversation.messages) {
        yield { conversation: conversation.id, id: message?.id, role: message?.role,
          time: message?.at, unit: "millis", parts: [message?.text] };
      }
    }
  }
}

function *jsonlRows(input, format, omitted) {
  let session, recognized = false, records = 0;
  for (const [line] of input.matchAll(/[^\n]+/g)) {
    if (!line.trim()) continue;
    if (++records > MAX_RECORDS) throw new Error("Record limit exceeded");
    const row = json(line, "transcript line");
    if (!obj(row)) {
      omitted.invalid++;
      continue;
    }
    if (format === "codex-jsonl") {
      if (row.type === "session_meta" && ref(row.payload?.id)) {
        if (session !== undefined && row.payload.id !== session) throw new Error("Conflicting Codex session metadata");
        session = row.payload.id;
        recognized = true;
      } else if (row.type === "event_msg" && row.payload?.type === "user_message") {
        yield { conversation: session, id: row.payload.message_id, role: "user", time: row.timestamp, unit: "iso",
          parts: [row.payload.message], allowFallback: true };
      }
    } else if (row.type === "user" || row.type === "assistant") {
      if (ref(row.sessionId)) recognized = true;
      yield { conversation: row.sessionId, id: row.uuid, role: row.type === "user" ? row.message?.role : undefined,
        time: row.timestamp, unit: "iso",
        parts: Array.isArray(row.message?.content) ? plainBlocks(row.message.content) : [row.message?.content],
        ignore: row.isMeta === true || row.isSidechain === true || row.isSynthetic === true || row.isCompactSummary === true ||
          row.sourceToolAssistantUUID !== undefined || row.toolUseResult !== undefined };
    }
  }
  if (!recognized) throw new Error("Unrecognized transcript layout");
}

export function extractCandidates(input, { format, account, now = Date.now() }) {
  if (!FORMATS.includes(format)) throw new Error("Unknown import format");
  if (typeof account !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(account)) throw new Error("Invalid account alias");
  if (typeof input !== "string" || Buffer.byteLength(input) > MAX_BYTES) throw new Error("Input byte limit exceeded");
  const source = `ideas:${format}:v1:${digest("account", format, account)}`;
  const omissions = { invalid: 0, other: 0, no_candidate: 0, duplicate: 0 };
  const candidates = new Map();
  const rows = format.endsWith("-jsonl") ? jsonlRows(input, format, omissions) : exportRows(input, format, omissions);
  let records = 0;
  for (const row of rows) {
    if (++records > MAX_RECORDS) throw new Error("Record limit exceeded");
    if (row.role !== "user" || row.ignore) {
      omissions.other++;
      continue;
    }
    const at = occurredAt(row.time, row.unit, now);
    const noId = row.id === undefined && row.allowFallback;
    if (!ref(row.conversation) || (!ref(row.id) && !noId) || at === null) {
      omissions.invalid++;
      continue;
    }
    const title = candidateTitle(row.parts);
    if (title === null) {
      omissions.no_candidate++;
      continue;
    }
    const episode = `ep:${digest("conversation", source, row.conversation)}`;
    const fraction = noId ? (row.time.match(/\.(\d+)/)?.[1] ?? "").padEnd(9, "0").slice(3) : null;
    const identity = noId ? ["fallback", at, fraction, row.parts] : ["provider", row.id];
    const event = `ev:${digest("message", episode, identity)}`;
    const previous = candidates.get(event);
    if (previous) {
      if (previous.title !== title || previous.at !== at) throw new Error("Conflicting copies of a source event");
      omissions.duplicate++;
      continue;
    }
    candidates.set(event, { title, source, event, episode, at, attribution: "user" });
    if (candidates.size > MAX_CANDIDATES) throw new Error("Candidate limit exceeded");
  }
  const ordered = [...candidates.values()].sort((left, right) => left.at - right.at || (left.event < right.event ? -1 : 1));
  return { candidates: ordered, omissions };
}
