/** The spare side of a manager stop, which `stopManager` runs for `down` and every `up` teardown.
 *
 *  One policy, one implementation: a stack stop that is not `--with-agents` snapshots the manager's
 *  seats, verifies the exact manager can release its local custody, and reports the agents left
 *  behind with the explicit reap route. `down.ts` grew this first (#964, #1301); the foreground
 *  signal path then re-teardowned the same stack with none of it (#1307). The helpers live here so
 *  the two teardown verbs cannot drift apart again. */
import { c } from "../ui.js";
import { loadManagerInstanceIdentity, loadMeshes, probeLiveness, type LocalProcessContext, type ManagerSpareSeats, resolveControlTarget } from "@cotal-ai/workspace";
import { askManager } from "@cotal-ai/workspace/control";
import { cliControl } from "./control.js";

export type SpareSeatRow = {
  name: string;
  lifecycleUid?: string;
  mode?: string;
  pid?: number;
  agent?: string;
  cwd?: string;
  status?: string;
};

/** Best-effort inventory for the operator-facing spare report. Detach safety is independently
 *  established by the exact-process capability marker, so a down broker cannot make the local
 *  manager unstoppable. A failure here is reported before that marker is read, so it promises
 *  nothing about the seats: a `stop` manager stops its in-process seats either way. */
export async function listManagerSeatsForSpare(context: LocalProcessContext, exact = false): Promise<SpareSeatRow[] | undefined> {
  const explain = (text: string) => { if (!exact) console.error(c.dim(text)); };
  const instanceId = exact ? loadManagerInstanceIdentity(context.root, context.space)?.instanceId : undefined;
  if (exact && !instanceId) return undefined;
  const mesh = loadMeshes().find((candidate) => candidate.root === context.root && candidate.space === context.space);
  if (!mesh) {
    explain("could not list managed agents (this root has no recorded mesh)");
    return undefined;
  }
  let target;
  try {
    target = await resolveControlTarget(
      { space: mesh.space, server: mesh.server },
      "control-caller-privileged",
      undefined,
      { onRefusal: "throw" },
    );
  } catch (e) {
    explain(`could not list managed agents (${(e as Error).message})`);
    return undefined;
  }
  const reply = await askManager(cliControl, target.space, target.server, "ps", undefined, target.auth, "any", undefined, instanceId ? { instanceId } : undefined);
  if (!reply.ok || !Array.isArray(reply.data)) {
    const reason = reply.code === "permission-denied"
      ? "access denied; continuing shutdown checks without an agent inventory. To inspect agents before stopping, run `cotal ps` with an authorized account"
      : reply.error ?? "invalid ps reply";
    explain(`could not list managed agents (${reason})`);
    return undefined;
  }
  return reply.data as SpareSeatRow[];
}

/** Report the pre-signal inventory after the manager stopped. A manager whose capability says its
 *  default stop also stops in-process seats (`stop`) has those seats reported as stopped when their
 *  recorded pid is gone, without their pre-signal status; every other row is reported as left, with its
 *  status, since an agent can be asleep. */
export function printSparedAgents(rows: SpareSeatRow[], seats: ManagerSpareSeats = "release"): void {
  const line = (row: SpareSeatRow, status: string | undefined) =>
    `  ${[row.name, row.mode, row.pid === undefined ? undefined : `pid ${row.pid}`, row.agent, row.cwd, status].filter(Boolean).join("  ·  ")}`;
  const stopped = seats === "stop" ? rows.filter((row) => row.pid !== undefined && probeLiveness(row.pid) === "dead") : [];
  const left = rows.filter((row) => !stopped.includes(row));
  if (stopped.length) {
    console.log(c.dim(`stopped ${stopped.length} managed agent${stopped.length === 1 ? "" : "s"} that ran inside the manager process:`));
    for (const row of stopped) console.log(line(row, undefined));
  }
  if (!left.length) return;
  console.log(c.dim(`left ${left.length} managed agent${left.length === 1 ? "" : "s"} (no longer managed):`));
  for (const row of left) console.log(line(row, row.status));
  console.log(c.dim("to stop managed agents with the stack: `cotal down --with-agents`"));
}

export function printLegacyManagerSpareUncertainty(): void {
  console.log(c.dim("manager version could not be verified; an older destructive SIGTERM handler may have reaped managed agents"));
}
