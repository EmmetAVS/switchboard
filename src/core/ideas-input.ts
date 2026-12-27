import { UserError } from "./ids";

export const IDEA_STATUSES = ["unknown", "exploratory", "active", "deferred", "abandoned", "rejected"] as const;
export const IDEA_ATTRIBUTIONS = ["user", "assistant", "collaborative", "endorsed", "acknowledged", "unknown"] as const;
export const IDEA_INTENTS = ["history", "related", "recommend", "recurring", "reconsider"] as const;
export type IdeaStatus = typeof IDEA_STATUSES[number];
export type IdeaAttribution = typeof IDEA_ATTRIBUTIONS[number];
export type IdeaIntent = typeof IDEA_INTENTS[number];

export interface IdeaCapture {
  title: string;
  summary?: string;
  source?: string;
  event?: string;
  episode?: string;
  at?: number;
  attribution?: IdeaAttribution;
  constraint?: string | null;
  revisit?: string | null;
  idea_id?: string;
}

export interface IdeaPatch {
  title?: string;
  summary?: string;
  constraint?: string | null;
  revisit?: string | null;
  status?: IdeaStatus;
  suppressed?: boolean;
}

export interface IdeaSearch { intent: IdeaIntent; query?: string; limit?: number; offset?: number }

export function checkFields(input: unknown, fields: readonly string[]) {
  if (input === null || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some((key) => !fields.includes(key))) {
    throw new UserError("Unexpected archive fields");
  }
}

const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;

export function ideaText(value: unknown, name: string, limit: number, required = false): string {
  if (typeof value !== "string" || value.length > limit || CONTROL.test(value) || (required && !value.trim())) {
    throw new UserError(`Invalid ${name}`);
  }
  return value.trim();
}

export function archiveRef(value: unknown, name: string): string {
  const ref = ideaText(value, name, 320, true);
  if (/[\r\n\t\u2028\u2029]/.test(ref)) throw new UserError(`Invalid ${name}`);
  return ref;
}

const optionalRef = (value: unknown, name: string) => value === undefined ? null : archiveRef(value, name);
const secondaryText = (value: unknown, name: string) => value === undefined || value === null ? null : ideaText(value, name, 1000) || null;

export function oneOf<T extends string>(value: unknown, values: readonly T[], name: string): T {
  if (!values.includes(value as T)) throw new UserError(`Invalid ${name}`);
  return value as T;
}

export function captureInput(input: IdeaCapture, now: number) {
  checkFields(input, ["title", "summary", "source", "event", "episode", "at", "attribution", "constraint", "revisit", "idea_id"]);
  const source = optionalRef(input.source, "source");
  const event = optionalRef(input.event, "event");
  if (event !== null && source === null) throw new UserError("An event requires a source");
  const at = input.at === undefined ? now : input.at;
  if (!Number.isSafeInteger(at) || at < 0 || at > now) throw new UserError("Invalid evidence timestamp");
  return {
    title: ideaText(input.title, "title", 240, true),
    summary: input.summary === undefined ? "" : ideaText(input.summary, "summary", 4000),
    source,
    event,
    episode: optionalRef(input.episode, "episode"),
    attribution: input.attribution === undefined ? "user" as const : oneOf(input.attribution, IDEA_ATTRIBUTIONS, "attribution"),
    at,
    constraint: secondaryText(input.constraint, "constraint"),
    revisit: secondaryText(input.revisit, "revisit"),
    idea_id: optionalRef(input.idea_id, "idea id"),
  };
}

export function patchInput(input: IdeaPatch) {
  checkFields(input, ["title", "summary", "constraint", "revisit", "status", "suppressed"]);
  if (input.suppressed !== undefined && typeof input.suppressed !== "boolean") throw new UserError("Invalid suppressed value");
  return {
    title: input.title === undefined ? undefined : ideaText(input.title, "title", 240, true),
    summary: input.summary === undefined ? undefined : ideaText(input.summary, "summary", 4000),
    constraint: input.constraint === undefined ? undefined : secondaryText(input.constraint, "constraint"),
    revisit: input.revisit === undefined ? undefined : secondaryText(input.revisit, "revisit"),
    status: input.status === undefined ? undefined : oneOf(input.status, IDEA_STATUSES, "status"),
    suppressed: input.suppressed === undefined ? undefined : Number(input.suppressed),
  };
}
