/** What the person stopped. It is an answer they asked for, and the app shows it as one, never as a failure. */
import { setTimeout as delay } from "node:timers/promises";
import { CommandFailure, isCommandFailure } from "@cotal-ai/workspace";

export function cancelled(message = "You stopped this."): CommandFailure {
  return new CommandFailure("refused", "USAGE_INVALID", message, { native: { code: "CANCELLED" } });
}

export function isCancelled(error: unknown): error is CommandFailure {
  return isCommandFailure(error) && error.native?.code === "CANCELLED";
}

export function stopIfCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw cancelled();
}

/** Wait, unless the person stops this first. */
export async function pause(ms: number, signal?: AbortSignal): Promise<void> {
  try { await delay(ms, undefined, { signal }); }
  catch (error) { stopIfCancelled(signal); throw error; }
}
