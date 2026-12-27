import type { NatsConnection } from "@nats-io/transport-node";
import { rejectionText, RunJournalPrefixTruncated, RunJournalRecordMalformed, RunJournalReplayIncomplete, type RunHostOutcome } from "@cotal-ai/core";

/** Close the scan's dedicated operator connection to end an outstanding broker read. */
export function stopRunScanOnAbort(nc: NatsConnection, signal: AbortSignal, log: (line: string) => void): () => void {
  const stop = () => { void nc.close().catch((e) => log(`! workflow-run scan connection close failed: ${rejectionText(e)}`)); };
  signal.addEventListener("abort", stop, { once: true });
  return () => signal.removeEventListener("abort", stop);
}

/** Whether a journal read failed over what the journal holds. Any other failure is about the way to it, and a
 *  later read may succeed. */
export function journalDamaged(error: unknown): boolean {
  try {
    return error instanceof RunJournalPrefixTruncated || error instanceof RunJournalReplayIncomplete || error instanceof RunJournalRecordMalformed;
  } catch {
    return false; // An error that cannot be inspected is none of these, and the caller reports it as it came.
  }
}

/** A validation problem without its rendered source frame (the caller holds the source). */
export function withoutFrame(e: Record<string, unknown>): Record<string, unknown> {
  const where = e.where;
  if (where === null || typeof where !== "object") return e;
  const { frame: _frame, ...rest } = where as Record<string, unknown>;
  return { ...e, where: rest };
}

export function describeOutcome(out: RunHostOutcome): string {
  if (out.status === "completed") return `completed in ${out.steps} step(s)`;
  if (out.status === "released") return `released - ${out.reason.name}: ${out.reason.message.split("\n")[0]}`;
  return `failed - ${out.error.code ? `${out.error.code} ` : ""}${out.error.name}: ${out.error.message.split("\n")[0]}`;
}
