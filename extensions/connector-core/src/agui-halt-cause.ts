/** A refused frame's identity, independent of its first-attempt or retry wording. */
export const haltRefusal = new WeakMap<Error, { position: string; cause: string }>();

/** Record refusal metadata stays local. Only the fixed reason is safe for connection status. */
export const recordRefusal = new WeakMap<Error, { position: string; cause: string; reason: string }>();

export function refusedRecord(failure: unknown, position: string, reason: string, cause?: string): Error {
  const error = failure instanceof Error ? failure : new Error(typeof failure === "string" ? failure : reason, { cause: failure });
  recordRefusal.set(error, { position, reason, cause: cause ?? error.message });
  return error;
}

/** An unchanged refusal's diagnostic: `null` is silent, a count is a short summary. */
export const refusalRetryReport = new WeakMap<Error, number | null>();
