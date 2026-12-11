/** Whether a local Manager process is the one the service's hosted census read: bound by the service's own unit
 *  records (pid and boot-scoped birth) and its cleanup record (the instance), not by its session directory. */
import type { DaemonStatus } from "./protocol.js";

export type HostedCoverage = "covered" | "unresolved" | "no-records";

/** The sentence for a Manager the hosted census cannot be shown to cover. */
export const UNCOVERED_MANAGER = (pid: number): string =>
  `The update cannot verify that Manager PID ${pid} is covered by the hosted Manager check. It may have running agents.`;

/** Build the matcher from the status the hosted census read. Not defined yet: every process has no records. */
export function hostedCoverage(_home: string, _status: Pick<DaemonStatus, "managers" | "hostedHandoff">): (pid: number) => HostedCoverage {
  return () => "no-records";
}
