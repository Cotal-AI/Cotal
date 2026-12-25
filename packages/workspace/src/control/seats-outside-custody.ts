import { askManager, type ControlClient } from "./manager.js";
import { resolveControlTarget } from "../control-target.js";
import { loadMeshes } from "../mesh-registry.js";
import { observeManagerInstance } from "../auth-identity.js";

/** One local Manager's status answer, or `undefined` when it did not answer in time. Only `stopImpact`
 *  is read. */
export interface LocalManagerStatus {
  space: string;
  status: { stopImpact?: unknown } | undefined;
  /** The folder whose Manager record could not be read, so no Manager was asked. */
  unreadableRoot?: string;
}

const UNKNOWN = "Seats outside custody: unknown.";

/** The seats each Manager's next stop ends, one line each, and a line for each Manager that did not
 *  answer. A seat its stop releases, or keeps state for, is not named: only the stop-impact row the
 *  Manager itself reports as `stop` says a seat is outside custody. */
export function seatsOutsideCustodyLines(managers: readonly LocalManagerStatus[]): string[] {
  const lines: string[] = [];
  for (const { space, status, unreadableRoot } of managers) {
    const agents = (status?.stopImpact as { agents?: unknown } | undefined)?.agents;
    if (!Array.isArray(agents)) {
      lines.push(`${space}: ${UNKNOWN} ${unreadableRoot === undefined ? "The Manager did not answer." : `The Manager record in ${unreadableRoot} could not be read.`}`);
      continue;
    }
    for (const row of agents) {
      const { name, defaultAction } = (row ?? {}) as { name?: unknown; defaultAction?: unknown };
      if (defaultAction === "stop" && typeof name === "string" && name)
        lines.push(`${space}: ${name}: not held by a custodian. The Manager's next stop ends it.`);
    }
  }
  return lines;
}

const NO_CLIENT: ControlClient = { versionSkew: (detail) => detail, roster: async () => [] };

/** Ask the status of the Manager of every space in this machine's mesh registry that records a Manager
 *  instance under its root, all at once, with `timeoutMs` for each status request after its connection is
 *  made. Only the recorded instance is asked, since another folder's Manager can serve the same space. One
 *  that refuses, cannot be reached or does not answer in time reads as `undefined`, and one whose record
 *  cannot be read is not asked. The registry and the records stay as they are. */
export async function readLocalManagerStatuses(timeoutMs = 3_000): Promise<LocalManagerStatus[]> {
  return Promise.all(loadMeshes().map(async ({ space, server, root }): Promise<LocalManagerStatus | undefined> => {
    const recorded = observeManagerInstance(root, space);
    if (recorded === undefined) return undefined;
    if (recorded === "unreadable") return { space, status: undefined, unreadableRoot: root };
    try {
      const { instanceId } = recorded;
      const target = await resolveControlTarget({ space, server }, "control-caller-privileged", instanceId, { onRefusal: "throw", readOnly: true });
      const reply = await askManager(NO_CLIENT, target.space, target.server, "managerStatus", undefined, target.auth, "owner", timeoutMs, { instanceId });
      const answered = reply.ok === true && reply.managerInstanceId === instanceId && reply.data !== null && typeof reply.data === "object";
      return { space, status: answered ? reply.data as { stopImpact?: unknown } : undefined };
    } catch {
      return { space, status: undefined };
    }
  })).then((rows) => rows.filter((row) => row !== undefined));
}
