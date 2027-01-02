import { assertLifecycleToken, type Command, type ParsedArgs } from "@cotal-ai/core";
import {
  CommandFailure, getSpaceAuth, jsonFlag, loadManagerInstanceIdentity, managerMaxAgentsFlag,
  mintControlInstrument, parseManagerMaxAgentsFlag, parseSeatCapFlag, plainFlag, presentationOf, resolveControlTarget,
  resolveMeshTarget, SEAT_CAP_UNLIMITED, seatCapText, validManagerMaxAgents, workspaceSecretStore, writeResult,
  type ControlTarget, type SeatCap, type Section,
} from "@cotal-ai/workspace";
import { askManager, managerFailure, unansweredDescribeRefusal } from "@cotal-ai/workspace/control";

type SetValues = { space?: string; instance?: string; "max-agents"?: string; "seat-cap"?: string };
type LimitChange = { maxAgents: number } | { seatCap: SeatCap };
type Limits = { maxAgents: number; occupied: number; seatCap?: SeatCap };

function requestedLimit(args: ParsedArgs): LimitChange {
  const v = args.values as SetValues;
  const maxAgents = parseManagerMaxAgentsFlag(v["max-agents"]);
  const seatCap = parseSeatCapFlag("`--seat-cap`", v["seat-cap"]);
  if (maxAgents !== undefined && seatCap !== undefined)
    throw new CommandFailure("refused", "USAGE_INVALID", "`cotal manager set` changes one limit at a time", { remedy: "run it once with `--max-agents <n>` and once with `--seat-cap <n>`" });
  const change = maxAgents !== undefined ? { maxAgents } : seatCap !== undefined ? { seatCap } : undefined;
  if (change === undefined || args.positionals.length !== 0)
    throw new CommandFailure("refused", "USAGE_INVALID", "`cotal manager set` requires `--max-agents <n>` or `--seat-cap <n>` and no positional arguments");
  if (v.instance !== undefined) {
    try { assertLifecycleToken(v.instance, "instance"); }
    catch { throw new CommandFailure("refused", "USAGE_INVALID", "`--instance` requires a full Manager instance ID"); }
  }
  return change;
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

/** What the saved limit means for the next spawn. */
function savedLimit(change: LimitChange, { maxAgents, occupied }: Limits): Section {
  if ("maxAgents" in change) return { title: "Manager slot limit saved", blocks: [
    { kind: "fields", rows: [["Slot limit", String(maxAgents)], ["Occupied slots", String(occupied)]] },
    { kind: "lines", lines: [occupied >= maxAgents ? "New spawns wait for occupancy to fall below the limit. No running seat was stopped." : "The limit applies to new spawns. No running seat was stopped."] },
  ] };
  return { title: "Manager seat cap saved", blocks: [
    { kind: "fields", rows: [["Seats per owner", seatCapText(change.seatCap)]] },
    { kind: "lines", lines: [change.seatCap === SEAT_CAP_UNLIMITED ? `The slot limit of ${maxAgents} is the only bound now.`
      : "An owner at or above the cap starts no new seat until one of theirs stops. No running seat was stopped."] },
  ] };
}

export const managerSetCommand: Command = {
  kind: "command",
  name: "set",
  group: "Manager",
  summary: "change and save a limit of the running Manager without stopping seats",
  usage: "cotal manager set --max-agents <n>|--seat-cap <n|unlimited> [--space <s>] [--instance <id>] [--json|--plain]",
  examples: [
    { command: "cotal manager set --max-agents 60", note: "change the slot limit without restarting the Manager" },
    { command: "cotal manager set --seat-cap 5", note: "let one owner hold five seats at a time" },
  ],
  outputs: ["json", "plain"],
  prepareMeshTarget: false,
  flags: [jsonFlag, plainFlag,
    { ...managerMaxAgentsFlag, description: "slot limit on the running Manager (1 to 120), saved for later starts" },
    { name: "seat-cap", type: "string", value: "<n|unlimited>", description: "live seats the running Manager admits per owner, saved for later starts" },
    { name: "space", short: "s", type: "string", value: "<s>", description: "select the space" },
    { name: "instance", type: "string", value: "<id>", description: "select one full Manager instance ID" },
  ],
  validate: requestedLimit,
  async run(args) {
    const change = requestedLimit(args);
    const what = "maxAgents" in change ? "slot limit" : "seat cap";
    const { target, instanceId } = await selectManager(args.values as SetValues);
    const at = { space: target.space, managerInstanceId: instanceId };
    const reply = await askManager({ versionSkew: (detail) => detail, roster: async () => [] }, target.space, target.server,
      "setLimits", change, target.auth, "owner", undefined, { instanceId });
    // This change fits the current contract, so a refusal before it was sent comes from an older one.
    if (!reply.ok && "seatCap" in change && reply.code === "bad-request" && !reply.answered)
      throw new CommandFailure("refused", "UNSUPPORTED", "this Manager runs an older Cotal, which keeps the seat cap it started with; nothing was changed", {
        target: at, native: { code: reply.code, outcome: reply.nativeOutcome }, remedy: "update Cotal on the Manager's computer, then run the command again" });
    if (!reply.ok) throw unansweredDescribeRefusal(reply, `changing the ${what}`, at)
      ?? managerFailure(reply, `changing the ${what}`, at);
    const data = reply.data as Limits;
    const applied = "maxAgents" in change ? validManagerMaxAgents(data?.maxAgents) : data?.seatCap === change.seatCap;
    if (!applied || !Number.isSafeInteger(data.occupied))
      throw new CommandFailure("unknown", "OPERATION_UNKNOWN", `the Manager did not confirm the applied ${what}`, { target: at });
    writeResult(presentationOf(args.values), { command: "manager set", target: at, result: { ...data, admissionsBlocked: data.occupied >= data.maxAgents } },
      (row) => ({ sections: [savedLimit(change, row)] }));
  },
};
