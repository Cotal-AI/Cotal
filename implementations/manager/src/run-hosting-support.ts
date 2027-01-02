import type { KV, KvEntry } from "@nats-io/kv";
import { TimeoutError, type NatsConnection } from "@nats-io/transport-node";
import { decodeEntry, EpEnvelopeError, readRunProgram, readRunRecord, rejectionText, RUN_ACTIVATION_WAIT_MS, RunJournalPrefixTruncated, RunJournalRecordMalformed, RunJournalReplayIncomplete, type RunHostDrive, type RunHostOutcome, type RunStatusValue } from "@cotal-ai/core";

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

/** Whether a run's record or program was read and is not one. As with a journal, any other failure is about the way to it. */
export function recordDamaged(error: unknown): boolean {
  try {
    return error instanceof EpEnvelopeError && error.code === "internal";
  } catch {
    return false;
  }
}

/** The status and the program of a run that is recorded running, or `undefined` for any other. `listed` is its status
 *  in the inventory, which only discovers candidates: the attempt a takeover derives comes from the record read here. */
export async function readRunningRun(kv: KV, endpoint: string, runId: string, listed: KvEntry | undefined) {
  if (listed === undefined || decodeEntry<RunStatusValue | null>(listed, listed.key)?.state !== "running") return undefined;
  const status = (await readRunRecord(kv, endpoint, runId))?.status;
  if (status === undefined || status.value.state !== "running") return undefined;
  return { status, program: await readRunProgram(kv, endpoint, runId) };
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

/** How long the activation wait gives one read of the run's record. The drive lets the requests on this connection
 *  outlast the broker, and this wait has an end of its own. */
const STATUS_READ_MS = 5_000;

/** Success requires this attempt's status. A recorded activation alone does not confirm restoration. */
export async function waitForActivationStatus(kv: KV, endpoint: string, runId: string, epoch: number,
  drive: RunHostDrive, journalActivated: () => boolean): Promise<void> {
  const recorded = async (): Promise<boolean> => {
    let limit: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => { limit = setTimeout(() => reject(new TimeoutError()), STATUS_READ_MS); });
    try { return (await Promise.race([readRunRecord(kv, endpoint, runId), late]))?.status?.value.epoch === epoch; }
    catch (error) {
      if (!(error instanceof TimeoutError) || !journalActivated()) throw error;
      throw new EpEnvelopeError("unavailable", `run ${runId}: activation was recorded, but reading this attempt's status timed out. Check the run's status before trying again`, undefined, "executed");
    } finally { clearTimeout(limit); }
  };
  const settled = drive.done.then((out) => ({ out }));
  const deadline = Date.now() + RUN_ACTIVATION_WAIT_MS;
  for (;;) {
    if (await recorded()) return;
    const early = await Promise.race([settled, new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 50))]);
    if (early !== undefined) {
      if (await recorded()) return;
      if (early.out.status === "released" && early.out.reason.name === "ResumeJournalReadInterrupted")
        throw new EpEnvelopeError("unavailable", early.out.reason.message, undefined, journalActivated() ? "executed" : "not-executed");
      if (journalActivated()) {
        throw new EpEnvelopeError("unavailable", `run ${runId}: activation was recorded, but this attempt's status could not be confirmed: ${describeOutcome(early.out)}`, undefined, "executed");
      }
      throw new EpEnvelopeError(early.out.status === "failed" ? "internal" : "failed-precondition", `run ${runId} did not start: ${describeOutcome(early.out)}`);
    }
    if (Date.now() > deadline) {
      const waited = RUN_ACTIVATION_WAIT_MS / 1000;
      if (journalActivated())
        throw new EpEnvelopeError("unavailable", `run ${runId}: activation was recorded, but this attempt's status could not be confirmed after ${waited}s. Check the run's status before trying again`, undefined, "executed");
      throw new EpEnvelopeError("unavailable", `run ${runId}: its drive has not activated after ${waited}s and was released; \`cotal run\` shows what it recorded, and a \`cotal run resume ${runId}\` tries again`);
    }
  }
}
