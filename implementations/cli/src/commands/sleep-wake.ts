import { oneLine, type Command, type FlagValues, type ParsedArgs } from "@cotal-ai/core";
import { CommandFailure, jsonFlag, plainFlag, presentationOf, recordOperationSpace, recordOperationWarning, resolveControlTarget, STOPPED_WAKE_WORK_WARNING, targetFlags, writeResult } from "@cotal-ai/workspace";
import { askManager, managerFailure, refuseUnregisteredManager, START_TIMEOUT_MS, unansweredDescribeRefusal } from "@cotal-ai/workspace/control";
import { cliControl, onFlag, refuseControlCreds } from "../lib/control.js";
import { recordTelemetryError } from "../telemetry.js";
import { managedAgentComplete, managedTarget, nameFlag, pinForTarget } from "./agents.js";

const wakeFlags = [...targetFlags, nameFlag("agent name; you can name it positionally"), onFlag, jsonFlag, plainFlag] as const;
const sleepFlags = [...wakeFlags, { name: "now", type: "boolean", description: "stop the agent even during a turn" }] as const;

type Verb = "sleep" | "wake";
type Receipt = { name: string; lifecycleUid: string; wakeBy?: number; conversation?: "same" | "fresh" };

function retryWords(v: ParsedArgs["values"]): string[] {
  return [...(v.now === true ? ["--now"] : []), ...(v.json ? ["--json"] : v.plain ? ["--plain"] : [])];
}

async function sleepWake(args: ParsedArgs, verb: Verb): Promise<void> {
  const v = args.values as FlagValues<typeof sleepFlags>;
  const name = managedTarget(args, verb, false, retryWords(v))!;
  refuseControlCreds(v.creds, v.space);
  const refusal = { onRefusal: "throw" as const };
  const warn = (space?: string, managerInstanceId?: string) => recordOperationWarning({
    code: "STOPPED_WAKE_WORK_MAY_REMAIN",
    message: `${oneLine(name)}: ${STOPPED_WAKE_WORK_WARNING}`,
    target: { space: space ?? null, managerInstanceId: managerInstanceId ?? null, agent: name },
  });
  const pin = await pinForTarget({ ...v, name }, `cotal ${verb}`, retryWords(v), { ...refusal, includeAsleep: true }).catch((error: unknown) => {
    if (verb === "wake") warn(v.space);
    throw error;
  });
  const on = pin.instanceId;
  if (v.on !== undefined && on !== undefined) {
    const reader = await resolveControlTarget(v, "control-caller-privileged", on, refusal);
    if (!reader.auth.bearer) await refuseUnregisteredManager(reader.space, reader.server, reader.auth, on);
  }
  const t = await resolveControlTarget(v, "control-caller-admin", on, refusal);
  recordOperationSpace(t.space);
  const input = verb === "sleep" && v.now ? { name, now: true } : { name };
  let inspected = false;
  if (verb === "wake") pin.beforeTargetSubmit = (row) => {
    inspected = true;
    // A waking row hides the stopped marker, including after an interrupted wake.
    if (row.stopped || row.status === "waking") warn(t.space, on);
  };
  // An unreadable inspect row blocks submission; still include the warning with that refusal.
  const reply = await askManager(cliControl, t.space, t.server, verb, input, t.auth, t.auth.bearer ? "owner" : "any", START_TIMEOUT_MS, pin)
    .finally(() => { if (verb === "wake" && !inspected) warn(t.space, on); });
  const target = { space: t.space, managerInstanceId: reply.managerInstanceId ?? on ?? null, agent: name };
  if (!reply.ok) {
    if (reply.preSubmitRefusal) recordTelemetryError(`the ${verb} request was refused before submission`);
    const failure = unansweredDescribeRefusal(reply, `agent ${verb}`, target) ?? managerFailure(reply, `agent ${verb}`, target);
    if (reply.answered && reply.nativeOutcome === "not-executed" && reply.error && (reply.code === "unavailable" || reply.code === "conflict"))
      throw new CommandFailure("refused", reply.code === "unavailable" ? "DEPENDENCY_UNAVAILABLE" : "CONFLICT", reply.error, { target, native: failure.native });
    throw failure;
  }
  const result = reply.data as Receipt | undefined;
  if (!result || typeof result.name !== "string" || typeof result.lifecycleUid !== "string")
    throw new CommandFailure("unknown", "OPERATION_UNKNOWN", `the Manager answered but the ${verb} receipt could not be read; the request was not repeated`, { target });
  writeResult(presentationOf(v), { command: verb, target, result }, (row) => ({ sections: [{ blocks: [{ kind: "lines", lines: [receiptLine(verb, row)] }] }] }));
}

function receiptLine(verb: Verb, result: Receipt): string {
  if (verb === "sleep") {
    const wakeBy = result.wakeBy === undefined ? null : new Date(result.wakeBy).toJSON();
    return wakeBy === null ? `${result.name} is asleep` : `${result.name} can stay asleep until ${wakeBy}`;
  }
  return result.conversation === "fresh" ? `${result.name} woke in a new conversation` : `${result.name} is awake`;
}

export const sleepWakeCommands: Command[] = (["sleep", "wake"] as const).map((verb): Command => {
  const flags = verb === "sleep" ? sleepFlags : wakeFlags;
  return {
    kind: "command", name: verb, group: "Agents",
    summary: verb === "sleep" ? "stop a managed agent and keep it for wake" : "start a sleeping managed agent again",
    usage: `cotal ${verb} (<name> | --name <name>)${verb === "sleep" ? " [--now]" : ""} [--on <instance>] [--json|--plain]`,
    examples: [{ command: `cotal ${verb} <name>`, note: `${verb} one managed agent` }],
    positionals: "<name>", flags, outputs: ["json", "plain"], prepareMeshTarget: false,
    validate: (args) => { presentationOf(args.values); managedTarget(args, verb, false, retryWords(args.values)); },
    run: (args) => sleepWake(args, verb),
    complete: (argv) => managedAgentComplete(argv, flags),
  };
});
