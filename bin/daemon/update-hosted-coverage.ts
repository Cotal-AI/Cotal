/** Whether a local Manager process is the one the service's hosted census read: bound by the service's own unit
 *  records (pid and boot-scoped birth) and its cleanup record (the instance), not by its session directory. */
import { join } from "node:path";
import { spaceSegment } from "@cotal-ai/workspace";
import { processBirth } from "./lifetime.js";
import { readManagerCleanup } from "./manager-cleanup.js";
import { recordedManagerUnitProcess } from "./manager-unit.js";
import type { DaemonStatus } from "./protocol.js";

export type HostedCoverage = "covered" | "unresolved" | "no-records";

/** The sentence for a Manager the hosted census cannot be shown to cover. */
export const UNCOVERED_MANAGER = (pid: number): string =>
  `The update cannot verify that Manager PID ${pid} is covered by the hosted Manager check. It may have running agents.`;

/** Build the matcher from the status the hosted census read. A service that hosts independent units
 *  (`hostedHandoff`) is expected to have a unit record for every Manager it reports; a missing one is unresolved. */
export function hostedCoverage(home: string, status: Pick<DaemonStatus, "managers" | "hostedHandoff">): (pid: number) => HostedCoverage {
  const rows = (status.managers ?? []).filter(row => row.pid !== undefined && row.instanceId);
  const unitsExpected = status.hostedHandoff === true;
  return pid => {
    const named = rows.filter(row => row.pid === pid);
    if (!named.length) return unitsExpected && rows.length ? "unresolved" : "no-records";
    if (named.length !== 1) return "unresolved";
    const row = named[0]!;
    let unit: { pid: number; birth: string } | undefined;
    try { unit = recordedManagerUnitProcess(join(home, "daemon", spaceSegment(row.space), "manager-unit.json")); }
    catch { return "unresolved"; }
    if (!unit) return unitsExpected ? "unresolved" : "no-records";
    let cleanup: ReturnType<typeof readManagerCleanup>;
    try { cleanup = readManagerCleanup(home, row.space); }
    catch { return "unresolved"; }
    const birth = processBirth(pid);
    if (unit.pid !== pid || !birth || unit.birth !== birth || cleanup?.phase !== "hosted" || cleanup.instanceId !== row.instanceId) return "unresolved";
    return processBirth(pid) === birth ? "covered" : "unresolved";
  };
}
