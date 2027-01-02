import type { ParsedArgs } from "@cotal-ai/core";
import { CommandFailure, ConfirmationRequired, presentationOf, writeResult, type Report } from "@cotal-ai/workspace";
import type { ServiceDefinitionSnapshot } from "../lib/service-definitions.js";
import { instanceProjection, serviceInstanceStore, type ServiceInstanceSnapshot } from "../lib/service-instances.js";
import { abandonRetainedNativeStop, abandonRetainedSignalStop, abandonStopCommand, retainedStop } from "../lib/service-process.js";
import { serviceDefinitionStore } from "../lib/service-definitions.js";
import { abandonNotice, STACK_ADAPTER, STACK_DEFINITION } from "../lib/stack-journal.js";

/** `service stop --abandon-stop <request-id>`: give up the stop this instance retains, for a service
 *  outside a stack: a native stop no receipt settles, or the signal stop of a broker whose exit the
 *  command that sent it never saw. It refuses while the process or that command still runs. The
 *  record becomes `failed`, which the next start relaunches. */
export async function abandonServiceStop(args: ParsedArgs, commandName: string, definition: ServiceDefinitionSnapshot, selected: ServiceInstanceSnapshot | undefined, scope: Record<string, unknown>): Promise<void> {
  const requestId = String(args.values["abandon-stop"]), { space, launch } = definition.record.value, target = { ...scope, requestId };
  if ((Object.values(STACK_DEFINITION) as string[]).includes(definition.name)) throw new CommandFailure("refused", "UNSUPPORTED", "a controller stack member's stop is given up with its whole stack; nothing was abandoned", { target, remedy: `run \`cotal down --abandon-stop ${requestId} --yes\` from the stack's folder` });
  const retained = selected && retainedStop(selected.record.value);
  if (!selected || retained?.requestId !== requestId) throw new CommandFailure("refused", "TARGET_NOT_FOUND", `${selected ? `instance ${selected.name}` : definition.name} retains no stop request with that ID; nothing was abandoned`, { target, remedy: retained && selected
    ? `the request it retains is ${retained.requestId}: \`${abandonStopCommand(definition.name, selected.name, space, retained.requestId)}\`` : `read its state with \`cotal service status ${definition.name} --space ${space}\`` });
  const command = abandonStopCommand(definition.name, selected.name, space, requestId);
  if (args.values.yes !== true) throw new ConfirmationRequired("--abandon-stop needs --yes, because it gives up the only record of what that stop did", { target, remedy: `run \`${command}\` to give it up` });
  const hold = serviceDefinitionStore(space).pin(definition);
  let given: Awaited<ReturnType<typeof abandonRetainedNativeStop>>;
  try {
    const current = serviceInstanceStore(space).read(selected.name) ?? selected;
    given = current.record.value.nativeStopRequired ? await abandonRetainedNativeStop(definition, current, requestId)
      : { row: abandonRetainedSignalStop(current, requestId), abandonment: { requestId, nativeStop: "abandoned", receipts: [], withAgents: false, cleanup: "not-checked" } };
  }
  finally { hold.release(); }
  const manager = launch.type === "adapter" && launch.adapter === STACK_ADAPTER.manager;
  const result = { kind: "service-stop-abandoned", ...instanceProjection(given.row), requestId, receipts: given.abandonment.receipts };
  writeResult(presentationOf(args.values), { command: commandName, target, result, warnings: [{ code: "STOP_ABANDONED", target, message: abandonNotice(manager ? "manager" : `service ${definition.name}`, manager, "command", given.abandonment) }] }, (row): Report => ({ sections: [
    { title: "Unconfirmed stop given up", blocks: [{ kind: "fields", rows: [["Definition", row.definition], ["Space", row.space], ["Instance", row.instanceId], ["Stop request", row.requestId], ["Recorded state", row.recordedState]] }] },
    { title: "Next", blocks: [{ kind: "commands", items: [{ command: `cotal service start ${row.definition} --space ${row.space}`, description: "Start it again" }] }] },
  ] }));
}
