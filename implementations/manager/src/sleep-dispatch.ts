import { EpEnvelopeError, type ControlReply, type EpEffectOutcome, type EpErrorCode } from "@cotal-ai/core";

const refusalCodes = new Map<string, EpErrorCode>([
  ["BAD_REQUEST", "bad-request"],
  ["PERMISSION_DENIED", "permission-denied"],
  ["TARGET_NOT_FOUND", "not-found"],
  ["LIFECYCLE_BLOCKED", "failed-precondition"],
  ["failed-precondition", "failed-precondition"],
  ["UNSUPPORTED", "unimplemented"],
  ["CONFLICT", "conflict"],
  ["DEPENDENCY_UNAVAILABLE", "unavailable"],
  ["OPERATION_FAILED", "internal"],
  ["OPERATION_UNKNOWN", "internal"],
]);

/** The code and outcome a refused control reply carries on the wire. A caller refuses a reply whose code is not in the
 *  endpoint catalog, and with it the text that says what happened. */
export function wireRefusal(reply: ControlReply): { code: EpErrorCode | undefined; outcome: EpEffectOutcome | undefined } {
  return { code: refusalCodes.get(reply.code ?? ""), outcome: reply.outcome ?? (reply.code === "OPERATION_UNKNOWN" ? "unknown" : undefined) };
}

export function sleepResult(command: "sleep" | "wake", reply: ControlReply, privateSessionIds: readonly string[]): unknown {
  if (reply.ok && reply.data && typeof reply.data === "object") {
    const data = reply.data as Record<string, unknown>;
    const { name, lifecycleUid } = data;
    if (command === "sleep" && data.check !== undefined) return { name, lifecycleUid, check: data.check };
    return command === "sleep"
      ? { name, lifecycleUid, asleepAt: data.asleepAt, ...(data.wakeBy !== undefined ? { wakeBy: data.wakeBy } : {}) }
      : { name, lifecycleUid, asleepForMs: data.asleepForMs, conversation: data.conversation };
  }
  if (reply.ok) return undefined;
  const { code = "internal", outcome } = wireRefusal(reply);
  const message = reply.error ?? "the operation failed";
  const safeMessage = privateSessionIds.reduce((text, id) => text.replaceAll(id, "[conversation]"), message);
  const details = reply.details?.filter((detail) => {
    const text = JSON.stringify(detail) ?? "";
    return !privateSessionIds.some((id) => text.includes(id));
  });
  throw new EpEnvelopeError(code, safeMessage, details, outcome);
}
