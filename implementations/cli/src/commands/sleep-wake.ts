import type { FlagValues, ParsedArgs } from "@cotal-ai/core";
import { CommandFailure, jsonFlag, plainFlag, presentationOf, recordOperationSpace, resolveControlTarget, targetFlags, writeResult } from "@cotal-ai/workspace";
import { askManager, managerFailure, refuseUnregisteredManager, START_TIMEOUT_MS, unansweredDescribeRefusal } from "@cotal-ai/workspace/control";
import { cliControl, onFlag, refuseControlCreds } from "../lib/control.js";
import { managedTarget, pinForTarget } from "./agents.js";

export const sleepWakeFlags = [...targetFlags, onFlag, jsonFlag, plainFlag] as const;
type Verb = "sleep" | "wake";
type Receipt = { name: string; lifecycleUid: string; sessionId: string; wakeBy?: number; conversation?: "same" | "fresh" | "copy"; storedCopiesFull?: { limit: number } };

export function validateSleepWake(args: ParsedArgs, verb: Verb): void {
  presentationOf(args.values);
  managedTarget(args, verb);
}

export async function sleepWake(args: ParsedArgs, verb: Verb): Promise<void> {
  const v = args.values as FlagValues<typeof sleepWakeFlags>;
  const name = managedTarget(args, verb)!;
  refuseControlCreds(v.creds, v.space);
  const refusal = { onRefusal: v.json ? "throw" as const : undefined };
  const pin = await pinForTarget({ ...v, name }, `cotal ${verb}`, v.json ? ["--json"] : v.plain ? ["--plain"] : [], { ...refusal, includeAsleep: true });
  const on = pin.instanceId;
  if (v.on !== undefined && on !== undefined) {
    const reader = await resolveControlTarget(v, "control-caller-privileged", on, refusal);
    if (!reader.auth.bearer) await refuseUnregisteredManager(reader.space, reader.server, reader.auth, on);
  }
  const t = await resolveControlTarget(v, "control-caller-admin", on, refusal);
  recordOperationSpace(t.space);
  const reply = await askManager(cliControl, t.space, t.server, verb, { name }, t.auth, t.auth.bearer ? "owner" : "any", START_TIMEOUT_MS, pin);
  const target = { space: t.space, managerInstanceId: reply.managerInstanceId ?? on ?? null, agent: name };
  if (!reply.ok) {
    const failure = unansweredDescribeRefusal(reply, `agent ${verb}`, target) ?? managerFailure(reply, `agent ${verb}`, target);
    if (verb === "wake" && reply.preSubmitRefusal && reply.code === "not-found" && !reply.selectedSeatChanged) {
      throw new CommandFailure("refused", "TARGET_NOT_FOUND", `no sleeping agent ${name} on this Manager`, { target, native: failure.native });
    }
    if (reply.answered && reply.error && !reply.unanswered) {
      const code = reply.nativeOutcome === "not-executed" && reply.code === "unavailable" ? "DEPENDENCY_UNAVAILABLE"
        : reply.nativeOutcome === "not-executed" && reply.code === "conflict" ? "CONFLICT" : failure.code;
      const outcome = code === "CONFLICT" || code === "DEPENDENCY_UNAVAILABLE" ? "refused" : failure.outcome;
      throw new CommandFailure(outcome, code, reply.error, { target, native: failure.native });
    }
    throw failure;
  }
  const result = reply.data as Receipt;
  if (!result || typeof result.name !== "string" || typeof result.lifecycleUid !== "string" || typeof result.sessionId !== "string")
    throw new CommandFailure("unknown", "OPERATION_UNKNOWN", `the Manager answered but the ${verb} receipt could not be read; the request was not repeated`, { target });
  writeResult(presentationOf(v), { command: verb, target, result }, (row) => ({ sections: [{ blocks: [{ kind: "lines", lines: receiptLines(verb, row) }] }] }));
}

function receiptLines(verb: Verb, result: Receipt): string[] {
  if (verb === "sleep") return [result.wakeBy === undefined ? `${result.name} is asleep` : `${result.name} can stay asleep until ${new Date(result.wakeBy).toISOString()}`];
  const sentence = result.conversation === "fresh" ? `${result.name} woke in a new conversation ${result.sessionId}, because the conversation it slept in was gone`
    : result.conversation === "copy" ? `${result.name} woke in a copy of its conversation` : `${result.name} is awake`;
  const limit = result.storedCopiesFull?.limit;
  return limit === undefined ? [sentence] : [sentence, `Stored copies reached their limit of ${limit} while ${result.name} slept, so older channel posts may have been dropped.`];
}
