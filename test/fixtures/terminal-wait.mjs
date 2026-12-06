import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const MAX_WINDOW_SECONDS = 25;
const MAX_RETRY_DELAY_MS = 4_000;

function endpoint(raw) {
  const url = new URL(raw);
  if (url.protocol !== "https:" || url.username || url.password || url.hash || url.search) {
    throw new Error("Supply an HTTPS MCP endpoint without credentials, query parameters or fragments.");
  }
  return url;
}

function parseResult(body, id) {
  if (body?.jsonrpc !== "2.0" || body.id !== id || body.error || body.result?.isError) {
    throw new Error("The scoped MCP call was rejected. Check the connector and request access.");
  }
  const content = body.result?.content?.find((item) => item.type === "text");
  const result = body.result?.structuredContent ?? (content ? JSON.parse(content.text) : null);
  if (!result || typeof result.status !== "string") throw new Error("The MCP wait returned an unrecognized result.");
  return result;
}

export async function waitInTerminal({
  mcpUrl, token, requestId, deadlineSeconds = 120, signal,
  fetcher = fetch, clock = Date.now, sleep = delay,
}) {
  const url = endpoint(mcpUrl);
  if (!token) throw new Error("Set SWITCHBOARD_WAIT_TOKEN to an already authorized scoped connector token.");
  if (!requestId || !Number.isFinite(deadlineSeconds) || deadlineSeconds <= 0 || deadlineSeconds > 900) {
    throw new Error("Specify a request ID and an overall deadline between 1 and 900 seconds.");
  }

  const deadline = clock() + deadlineSeconds * 1_000;
  let id = 0;
  let retryDelay = 500;
  while (clock() < deadline) {
    signal?.throwIfAborted();
    const started = clock();
    const remaining = deadline - started;
    const windowMs = Math.min(MAX_WINDOW_SECONDS * 1_000, remaining);
    const attemptSignal = AbortSignal.timeout(Math.ceil(Math.min(windowMs + 5_000, remaining)));
    const requestSignal = signal ? AbortSignal.any([signal, attemptSignal]) : attemptSignal;
    let response;
    try {
      response = await fetcher(url, {
        method: "POST",
        redirect: "error",
        signal: requestSignal,
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${token}`,
          "mcp-protocol-version": "2025-11-25",
        },
        body: JSON.stringify({
          jsonrpc: "2.0", id: ++id, method: "tools/call",
          params: {
            name: "request_wait",
            arguments: { request_id: requestId, timeout_seconds: windowMs / 1_000 },
          },
        }),
      });
    } catch {
      signal?.throwIfAborted();
    }

    let result;
    if (response?.ok) {
      try {
        result = parseResult(await response.json(), id);
      } catch {
        signal?.throwIfAborted();
        if (!attemptSignal.aborted) throw new Error("The scoped MCP wait returned an invalid or rejected response.");
        response = undefined;
      }
    }
    if (result) {
      if (result.status !== "timeout") return result;
      retryDelay = 500;
      const pause = Math.min(500 - (clock() - started), deadline - clock());
      if (pause > 0) await sleep(pause, undefined, { signal });
      continue;
    }

    const retryable = !response || response.status === 429 || response.status === 502 ||
      response.status === 503 || response.status === 504;
    if (!retryable) throw new Error(`MCP wait failed with HTTP ${response.status}.`);
    await response?.body?.cancel().catch(() => {});
    const header = response?.headers?.get("retry-after");
    const retryAfter = header && /^\d+$/.test(header) ? Number(header) * 1_000 : 0;
    const pause = Math.min(Math.max(retryAfter, retryDelay), deadline - clock());
    if (pause > 0) await sleep(pause, undefined, { signal });
    retryDelay = Math.min(retryDelay * 2, MAX_RETRY_DELAY_MS);
  }
  signal?.throwIfAborted();
  return { status: "timeout", request_id: requestId, next: "Use the normal inbox or wait again for this request." };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  try {
    const [mcpUrl, requestId, seconds] = process.argv.slice(2);
    if (!mcpUrl || !requestId) throw new Error("Usage: node experiments/l2/terminal-wait.mjs <mcp-url> <request-id> [deadline-seconds]");
    const result = await waitInTerminal({
      mcpUrl, requestId, token: process.env.SWITCHBOARD_WAIT_TOKEN,
      deadlineSeconds: seconds === undefined ? 120 : Number(seconds), signal: controller.signal,
    });
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error(controller.signal.aborted ? "Wait cancelled. The request remains available in Switchboard." : error.message);
    process.exitCode = controller.signal.aborted ? 130 : 1;
  } finally {
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", interrupt);
  }
}
