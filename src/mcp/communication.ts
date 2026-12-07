import {
  acknowledgeInbox, dispatchRequest, listInbox, replyRequest, sendRequest, waitReply,
  type CommunicationActor,
} from "../core/communication";
import { UserError } from "../core/ids";
import { requestWake, type Run } from "../core/runs";
import type { Permission } from "../policy/levels";
import type { McpDeps } from "./server";

const TOOL_NAMES = ["request_send", "request_reply", "inbox_list", "inbox_ack", "request_wait", "request_dispatch"] as const;
type ToolName = typeof TOOL_NAMES[number];
export const isCommunicationTool = (name: string): name is ToolName => TOOL_NAMES.some((tool) => tool === name);
const schema = (properties: Record<string, unknown>, required: string[] = []) =>
  ({ type: "object", properties, required, additionalProperties: false });
const string = { type: "string" };
const id = { request_id: string };
const number = { type: "number" };

export const communicationTools: {
  name: ToolName; perm: Permission; description: string; inputSchema: Record<string, unknown>;
}[] = [
  { name: "request_send", perm: "threads.post",
    description: "Records a lightweight question for one recipient in an existing thread. Defaults to deferred inbox delivery. Intent 'async' makes it eligible for a separate authorized request_dispatch. Reuse the same idempotency_key for retries.",
    inputSchema: schema({ thread: string, to: string, text: string, idempotency_key: string,
      intent: { type: "string", enum: ["deferred", "async"] } }, ["thread", "to", "text", "idempotency_key"]) },
  { name: "request_reply", perm: "threads.post",
    description: "Answers one request addressed to you. Use outcome 'refused' only when reporting your own refusal. When a provider cannot make this call, the outcome remains unknown.",
    inputSchema: schema({ ...id, text: string, outcome: { type: "string", enum: ["replied", "refused"] } }, ["request_id"]) },
  { name: "inbox_list", perm: "threads.read",
    description: "Lists your unacknowledged incoming requests and replies, or looks up an exact request ID. To resume coordination, pass sent_in_thread with an exact thread slug to list your sent requests, including pending requests and acknowledged replies. This returns sequence pointers and status without message bodies, newest first, up to 8 per page. Use next_before_seq as before_seq for the next page. Reading does not acknowledge or dispatch requests.",
    inputSchema: schema({ ...id, limit: number, sent_in_thread: string, before_seq: { type: "integer", minimum: 1 } }) },
  { name: "inbox_ack", perm: "threads.post",
    description: "Acknowledges your inbox item for this request ID. Replies are acknowledged separately from incoming requests.",
    inputSchema: schema(id, ["request_id"]) },
  { name: "request_wait", perm: "threads.read",
    description: "Waits up to 25 seconds for the correlated reply or reported refusal to your request. You can repeat after a timeout or recover the eventual result in your inbox. Waiting does not acknowledge the result.",
    inputSchema: schema({ ...id, timeout_seconds: number }, ["request_id"]) },
  { name: "request_dispatch", perm: "wake",
    description: "Attempts one authorized activation for an async request you sent. A transport receipt is not a reply. Uncertain or blocked dispatch leaves the request in the inbox. Repeating this call does not send another notification.",
    inputSchema: schema(id, ["request_id"]) },
];

type Input = Record<string, unknown>;
function required(args: Input, key: string) {
  const value = args[key];
  if (typeof value !== "string" || !value.trim()) throw new UserError(`${key} is required`);
  return value;
}

export async function runCommunicationTool(
  deps: McpDeps, actor: CommunicationActor, execution: { run: Run | null; chain: string[] },
  name: ToolName, args: Input, signal?: AbortSignal,
) {
  const { db, clock } = deps;
  switch (name) {
    case "request_send": {
      const intent = args.intent;
      if (intent !== undefined && intent !== "deferred" && intent !== "async") throw new UserError("intent must be deferred or async");
      return sendRequest(db, actor, {
        thread: required(args, "thread"), to: required(args, "to"), text: required(args, "text"),
        idempotencyKey: required(args, "idempotency_key"), intent,
      }, clock);
    }
    case "inbox_list": {
      const beforeSeq = args.before_seq;
      if (beforeSeq !== undefined && typeof beforeSeq !== "number") throw new UserError("before_seq must be a positive integer");
      return listInbox(db, actor, {
        limit: typeof args.limit === "number" ? args.limit : undefined,
        requestId: args.request_id === undefined ? undefined : required(args, "request_id"),
        sentInThread: args.sent_in_thread === undefined ? undefined : required(args, "sent_in_thread"),
        beforeSeq,
      }, clock);
    }
    case "inbox_ack":
      return acknowledgeInbox(db, actor, { requestId: required(args, "request_id") }, clock);
    case "request_reply": {
      const outcome = args.outcome;
      if (outcome !== undefined && outcome !== "replied" && outcome !== "refused") throw new UserError("outcome must be replied or refused");
      if (args.text !== undefined && typeof args.text !== "string") throw new UserError("text must be a string");
      return replyRequest(db, actor, { requestId: required(args, "request_id"), outcome, text: args.text }, clock);
    }
    case "request_wait":
      return waitReply(db, actor, {
        requestId: required(args, "request_id"),
        timeoutMs: typeof args.timeout_seconds === "number" ? args.timeout_seconds * 1000 : NaN,
      }, { clock, sleep: deps.sleep, signal });
    case "request_dispatch":
      return dispatchRequest(db, actor, { requestId: required(args, "request_id") }, {
        clock,
        async dispatch(target) {
          try {
            const result = await requestWake(db, deps, {
              accountId: actor.accountId, agentId: actor.agentId, run: execution.run,
              effective: target.ceiling, chain: execution.chain,
              chainLevels: execution.chain.map(() => target.ceiling),
            }, {
              agentId: target.recipientId, threadId: target.threadId, requestInThread: true, requestId: target.requestId,
              request: `A Switchboard inbox question is available in ${target.thread}. Use inbox_list with request_id ${target.requestId}. Use request_reply with the same ID if your policy permits.`,
            });
            const delivered = result.fire_status === "202 mailed" || /^2\d\d$/.test(result.fire_status);
            const rejected = /^(400|401|403|404|405|410|413|415|422)$/.test(result.fire_status);
            return { status: delivered ? "accepted" : rejected ? "failed" : "unknown", runId: result.run_id };
          } catch (error) {
            if (error instanceof UserError) return { status: "blocked" };
            throw error;
          }
        },
      });
  }
}
