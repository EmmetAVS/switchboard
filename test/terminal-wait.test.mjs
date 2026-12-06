import assert from "node:assert/strict";
import { test } from "node:test";
import { waitInTerminal } from "./fixtures/terminal-wait.mjs";

const options = { mcpUrl: "https://switchboard.invalid/api/mcp/test/cap/2", token: "fixture", requestId: "request-1" };
const result = (id, value) => Response.json({
  jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(value) }] },
});

test("terminal wait reuses the same scoped endpoint, stops at the correlated reply, and keeps windows bounded", async () => {
  let now = 0;
  const attempts = [];
  const value = await waitInTerminal({
    ...options, deadlineSeconds: 60, clock: () => now,
    fetcher: async (url, init) => {
      const call = JSON.parse(init.body);
      assert.equal(url.href, options.mcpUrl);
      assert.equal(init.headers.authorization, "Bearer fixture");
      assert.equal(init.redirect, "error");
      assert.equal(call.params.name, "request_wait");
      assert.equal(call.params.arguments.request_id, options.requestId);
      attempts.push(call.params.arguments.timeout_seconds);
      now += call.id < 3 ? 24_000 : 2_000;
      return result(call.id, { status: call.id === 3 ? "replied" : "timeout" });
    },
  });
  assert.deepEqual(attempts, [25, 25, 12]);
  assert.equal(value.status, "replied");
});

test("terminal wait backs off on transient failure and stops after refusal or authorization failure", async () => {
  let now = 0;
  const pauses = [];
  const value = await waitInTerminal({
    ...options, clock: () => now,
    sleep: async (ms) => { pauses.push(ms); now += ms; },
    fetcher: async (_, init) => {
      const { id } = JSON.parse(init.body);
      return id === 1 ? new Response("busy", { status: 429, headers: { "retry-after": "2" } }) :
        result(id, { status: "refused" });
    },
  });
  assert.deepEqual(pauses, [2000]);
  assert.equal(value.status, "refused");
  let attempts = 0;
  await assert.rejects(waitInTerminal({
    ...options, fetcher: async () => { attempts++; return new Response(null, { status: 403 }); },
  }), /403/);
  assert.equal(attempts, 1);
});

test("terminal wait cancels the active call and treats a deadline as durable fallback", async () => {
  const controller = new AbortController();
  await assert.rejects(waitInTerminal({
    ...options, signal: controller.signal, fetcher: async (_, { signal }) => {
      controller.abort();
      signal.throwIfAborted();
    },
  }), { name: "AbortError" });
  let now = 0;
  const value = await waitInTerminal({
    ...options, clock: () => now, deadlineSeconds: 1,
    fetcher: async (_, init) => {
      now = 1000;
      return result(JSON.parse(init.body).id, { status: "timeout" });
    },
  });
  assert.equal(value.status, "timeout");
  assert.equal(value.request_id, "request-1");
});
