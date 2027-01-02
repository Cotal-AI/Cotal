/** What the person stopped: its work has ended, and what it had already done stays. It is an answer they asked for, and the app
 *  shows it as one, never as a failure. A change whose end nobody saw is never this, but `OPERATION_UNKNOWN`. */
import { setTimeout as delay } from "node:timers/promises";
import { CommandFailure, isCommandFailure } from "@cotal-ai/workspace";

/** `turnedOn` is false where a turn-on left nothing on, so nobody has to look for it. */
export function cancelled(message = "You stopped this.", detail?: { readonly turnedOn: false }): CommandFailure {
  return new CommandFailure("refused", "USAGE_INVALID", message, { native: { code: "CANCELLED", ...(detail ? { detail } : {}) } });
}

export function isCancelled(error: unknown): error is CommandFailure {
  return isCommandFailure(error) && error.native?.code === "CANCELLED";
}

export function stopIfCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw cancelled();
}

/** Give up something that only reads once the person stops it. What it was doing ends on its own, and nobody reads the result. */
export async function unlessStopped<T>(read: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return await read;
  let stop!: () => void;
  const stopped = new Promise<never>((_, reject) => { stop = () => reject(cancelled()); });
  if (signal.aborted) stop(); else signal.addEventListener("abort", stop, { once: true });
  try { return await Promise.race([stopped, read]); } finally { signal.removeEventListener("abort", stop); }
}

/** Wait, unless the person stops this first. */
export async function pause(ms: number, signal?: AbortSignal): Promise<void> {
  try { await delay(ms, undefined, { signal }); }
  catch (error) { stopIfCancelled(signal); throw error; }
}
