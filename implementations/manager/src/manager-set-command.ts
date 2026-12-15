import { assertLifecycleToken, type Command, type ParsedArgs } from "@cotal-ai/core";
import {
  CommandFailure, getSpaceAuth, jsonFlag, loadManagerInstanceIdentity, managerMaxAgentsFlag,
  mintControlInstrument, parseManagerMaxAgentsFlag, plainFlag, presentationOf, resolveControlTarget,
  resolveMeshTarget, validManagerMaxAgents, workspaceSecretStore, writeResult, type ControlTarget,
} from "@cotal-ai/workspace";
import { askManager, managerFailure, unansweredDescribeRefusal } from "@cotal-ai/workspace/control";

type SetValues = { space?: string; instance?: string; "max-agents"?: string };

function requestedLimit(args: ParsedArgs): number {
  const v = args.values as SetValues;
  const maxAgents = parseManagerMaxAgentsFlag(v["max-agents"]);
  if (maxAgents === undefined || args.positionals.length !== 0)
    throw new CommandFailure("refused", "USAGE_INVALID", "`cotal manager set` requires `--max-agents <n>` and no positional arguments");
  if (v.instance !== undefined) {
    try { assertLifecycleToken(v.instance, "instance"); }
    catch { throw new CommandFailure("refused", "USAGE_INVALID", "`--instance` requires a full Manager instance ID"); }
  }
  return maxAgents;
}

async function selectManager(v: SetValues): Promise<{ target: ControlTarget; instanceId: string }> {
  const mesh = resolveMeshTarget(process.cwd(), { space: v.space });
  const localInstance = loadManagerInstanceIdentity(mesh.root, mesh.space)?.instanceId;
  const instanceId = v.instance ?? localInstance;
  if (mesh.mode === "open") throw new CommandFailure("refused", "PERMISSION_DENIED", "changing a running Manager's settings requires an authenticated space");
  // A shared local Manager on a user-auth space is owned by its space signer, not a participant.
  if (mesh.mode === "user" && instanceId !== undefined && instanceId === localInstance) {
    const auth = await getSpaceAuth(workspaceSecretStore(mesh.root), mesh.space);
    if (auth) {
      const { creds, epCaller } = await mintControlInstrument({ ...mesh, auth }, "admin", instanceId);
      return { target: { ...mesh, auth: { creds, epCaller, tls: mesh.tlsRequired } }, instanceId };
    }
  }
  if (instanceId === undefined && mesh.mode !== "user")
    throw new CommandFailure("refused", "TARGET_NOT_FOUND", "this root has no recorded Manager instance", { remedy: "find the full Manager instance ID and pass it with `--instance`" });
  const target = await resolveControlTarget({ space: mesh.space }, "control-caller-admin", instanceId, { onRefusal: "throw" });
  const pinned = instanceId ?? target.auth.managerInstanceId;
  if (pinned === undefined) throw new CommandFailure("refused", "TARGET_NOT_FOUND", "no single Manager instance was selected");
  return { target, instanceId: pinned };
}

export const managerSetCommand: Command = {
  kind: "command",
  name: "set",
  group: "Manager",
  summary: "change and save the running Manager's slot limit without stopping seats",
  usage: "cotal manager set --max-agents <n> [--space <s>] [--instance <id>] [--json|--plain]",
  examples: [{ command: "cotal manager set --max-agents 60", note: "change the slot limit without restarting the Manager" }],
  outputs: ["json", "plain"],
  prepareMeshTarget: false,
  flags: [jsonFlag, plainFlag,
    { ...managerMaxAgentsFlag, description: "slot limit on the running Manager (1 to 120), saved for later starts" },
    { name: "space", short: "s", type: "string", value: "<s>", description: "select the space" },
    { name: "instance", type: "string", value: "<id>", description: "select one full Manager instance ID" },
  ],
  validate: requestedLimit,
  async run(args) {
    const maxAgents = requestedLimit(args);
    const { target, instanceId } = await selectManager(args.values as SetValues);
    const at = { space: target.space, managerInstanceId: instanceId };
    const reply = await askManager({ versionSkew: (detail) => detail, roster: async () => [] }, target.space, target.server,
      "setLimits", { maxAgents }, target.auth, "owner", undefined, { instanceId });
    if (!reply.ok) throw unansweredDescribeRefusal(reply, "changing the slot limit", at)
      ?? managerFailure(reply, "changing the slot limit", at);
    const data = reply.data as { maxAgents: number; occupied: number };
    if (!validManagerMaxAgents(data?.maxAgents) || !Number.isSafeInteger(data.occupied))
      throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "the Manager did not confirm the applied slot limit", { target: at });
    writeResult(presentationOf(args.values), { command: "manager set", target: at, result: { ...data, admissionsBlocked: data.occupied >= data.maxAgents } },
      (row) => ({ sections: [{ title: "Manager slot limit saved", blocks: [
        { kind: "fields", rows: [["Slot limit", String(row.maxAgents)], ["Occupied slots", String(row.occupied)]] },
        { kind: "lines", lines: [row.admissionsBlocked ? "New spawns wait for occupancy to fall below the limit. No running seat was stopped." : "The limit applies to new spawns. No running seat was stopped."] },
      ] }] }));
  },
};
