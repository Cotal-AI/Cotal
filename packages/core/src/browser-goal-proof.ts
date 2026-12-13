/** The check a goal follow runs before it submits on a fallback surface (SPEC 13.7 "Tolerated output", rule 4). */
import type { EpAttributedReply } from "./endpoint-call.js";
import { EpEnvelopeError, type EpErrorCode } from "./endpoint-error.js";

/**
 * Prove that `goal-result` still honors this host's pins by reading it for a goal id no one holds, so
 * no goal is ever submitted that could not be read back. Every refusal is `not-executed`. A
 * `contract-mismatch` or `unimplemented` answer becomes `failed-precondition`, since only new host
 * contracts fix it. Any other failure keeps its code and details, so an unanswered read still reads
 * as one. When `signal` aborts, the read's own error is replaced by an unmarked one, so the follow
 * reports its deadline or stop as `not-executed` and never as an unknown outcome of a submission that
 * was never published.
 */
export async function proveGoalResult(endpoint: string, signal: AbortSignal, read: (goalId: string) => Promise<EpAttributedReply>): Promise<void> {
  const refuse = (code: EpErrorCode, message: string, details?: EpEnvelopeError["details"]): never => {
    if (code === "contract-mismatch" || code === "unimplemented")
      throw new EpEnvelopeError("failed-precondition", `endpoint "${endpoint}" serves a newer cluster than this host holds, and its "goal-result" does not serve this host's contract (${code}: ${message}); nothing was submitted, update this host's contracts (SPEC 13.7)`, undefined, "not-executed");
    throw new EpEnvelopeError(code, `the "goal-result" read before the submission failed: ${message}; nothing was submitted (SPEC 13.7)`, details, "not-executed");
  };
  let attributed: EpAttributedReply;
  try { attributed = await read(globalThis.crypto.randomUUID()); }
  catch (err) {
    if (signal.aborted) throw new Error(`the "goal-result" read before the submission was cut off; nothing was submitted`);
    return err instanceof EpEnvelopeError ? refuse(err.code, err.message, err.details) : refuse("internal", err instanceof Error ? err.message : String(err));
  }
  const e = attributed.reply.error;
  if (attributed.reply.ok !== true) refuse((e?.code ?? "internal") as EpErrorCode, e?.message ?? "no message", e?.details);
}
