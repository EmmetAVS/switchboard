import { APP_VERSION } from "../version";

// MCP 2026-07-28 Streamable HTTP. Request metadata describes the protocol,
// never the caller's identity, retained context, or authority.
export const MODERN_PROTOCOL = "2026-07-28";
export const LEGACY_PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26"];
export const SUPPORTED_PROTOCOLS = [MODERN_PROTOCOL, ...LEGACY_PROTOCOLS];
export const SERVER_INFO = { name: "agent-switchboard", version: APP_VERSION };

const VERSION = "io.modelcontextprotocol/protocolVersion";
const CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";
const CLIENT_INFO = "io.modelcontextprotocol/clientInfo";
const SERVER_INFO_KEY = "io.modelcontextprotocol/serverInfo";
const METHOD_HEADER = "Mcp-Method";
const NAME_HEADER = "Mcp-Name";
const VERSION_HEADER = "MCP-Protocol-Version";
const NAME_FIELD = new Map([["tools/call", "name"], ["resources/read", "uri"], ["prompts/get", "name"]]);

type JsonObject = Record<string, unknown>;
type RpcId = number | string;
export interface ModernRequest { id: RpcId; method: string; params: JsonObject }

const isObject = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);
const validId = (id: unknown): id is RpcId => typeof id === "string" || (typeof id === "number" && Number.isSafeInteger(id));
const requestVersion = (body: JsonObject) => isObject(body.params) && isObject(body.params._meta) ? body.params._meta[VERSION] : undefined;

export function usesModernProtocol(req: Request, body?: unknown) {
  const version = req.headers.get(VERSION_HEADER);
  const modernBody = isObject(body) && (body.method === "server/discover" || requestVersion(body) !== undefined);
  if (version !== null && LEGACY_PROTOCOLS.includes(version)) return modernBody;
  return modernBody || version !== null || req.headers.has(METHOD_HEADER);
}

function originAllowed(req: Request) {
  const origin = req.headers.get("origin");
  if (origin === null) return true;
  try {
    const caller = new URL(origin);
    const target = new URL(req.url);
    // A local dev endpoint only accepts its own origin. The public HTTPS
    // service accepts HTTPS browser clients, whose bearer grant is checked separately.
    return caller.origin === origin && (origin === target.origin || (target.protocol === "https:" && caller.protocol === "https:"));
  } catch { return false; }
}

export function logProtocolNegotiation(requested: unknown, selected?: string) {
  const revision = typeof requested === "string" && /^\d{4}-\d{2}-\d{2}$/.test(requested) ? requested : "unspecified";
  console.info("mcp protocol negotiation", { requested: revision, ...(selected ? { selected } : {}) });
}

export function modernError(id: RpcId | null, code: number, message: string, status = 400, data?: JsonObject) {
  const error = { code, message, ...(data ? { data } : {}) };
  return Response.json({ jsonrpc: "2.0", id, error }, { status, headers: { "cache-control": "no-store" } });
}

export function modernResult(id: RpcId, output: JsonObject, cacheable = false) {
  const result = {
    ...output,
    resultType: "complete",
    ...(cacheable ? { ttlMs: 0, cacheScope: "private" } : {}),
    _meta: { [SERVER_INFO_KEY]: SERVER_INFO },
  };
  return Response.json({ jsonrpc: "2.0", id, result }, { headers: { "cache-control": "no-store" } });
}

function decodeName(name: string | null) {
  if (name === null || !/^[\x21-\x7e](?:[\x09\x20-\x7e]*[\x21-\x7e])?$/.test(name)) return null;
  if (!name.startsWith("=?base64?") || !name.endsWith("?=")) return name;
  try {
    const encoded = name.slice(9, -2);
    const binary = atob(encoded);
    if (btoa(binary) !== encoded) return null;
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Uint8Array.from(binary, (character) => character.charCodeAt(0)));
  } catch { return null; }
}

export function validateModernRequest(req: Request, body: unknown): ModernRequest | Response {
  const id = isObject(body) && validId(body.id) ? body.id : null;
  if (!originAllowed(req)) return modernError(null, -32600, "Origin not allowed", 403);
  if (!isObject(body) || body.jsonrpc !== "2.0" || typeof body.method !== "string" || id === null) {
    return modernError(id, -32600, "Invalid JSON-RPC request");
  }
  const revision = req.headers.get(VERSION_HEADER);
  if (revision !== null && !SUPPORTED_PROTOCOLS.includes(revision)) {
    logProtocolNegotiation(revision);
    return modernError(id, -32022, "Unsupported protocol version", 400, { supported: SUPPORTED_PROTOCOLS, requested: revision });
  }
  const { method, params } = body;
  if (revision !== MODERN_PROTOCOL || requestVersion(body) !== revision || req.headers.get(METHOD_HEADER) !== method || req.headers.has("Mcp-Session-Id")) {
    return modernError(id, -32020, "MCP version or method headers do not match the request, or a retired session header was sent");
  }
  // The version check above also verified the presence of the params/_meta objects.
  if (!isObject(params) || !isObject(params._meta) || !isObject(params._meta[CAPABILITIES])) {
    return modernError(id, -32602, "Missing or invalid client capabilities in request metadata");
  }
  const client = params._meta[CLIENT_INFO];
  if (client !== undefined && (!isObject(client) || typeof client.name !== "string" || typeof client.version !== "string")) {
    return modernError(id, -32602, "Invalid client information in request metadata");
  }
  const nameField = NAME_FIELD.get(method);
  if (nameField) {
    const name = params[nameField];
    if (typeof name !== "string" || !name || decodeName(req.headers.get(NAME_HEADER)) !== name) {
      return modernError(id, -32020, "Mcp-Name header does not match the request");
    }
  }
  if (method === "tools/call" && params.arguments !== undefined && !isObject(params.arguments)) {
    return modernError(id, -32602, "Tool arguments must be an object");
  }
  return { id, method, params };
}
