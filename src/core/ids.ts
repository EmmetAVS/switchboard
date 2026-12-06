export const now = () => Date.now();

export function randomId(bytes = 16): string {
  const b = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export class UserError extends Error {
  /** `extra`: more fields for the tool result (an approval_id, what to do next). */
  constructor(message: string, readonly code = "invalid", readonly extra?: Record<string, unknown>) { super(message); }
}
