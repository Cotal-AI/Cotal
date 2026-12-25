import { askManager, type ControlClient } from "./manager.js";
import { resolveControlTarget } from "../control-target.js";
import { loadMeshes } from "../mesh-registry.js";
import { managerInstanceRecorded } from "../auth-identity.js";

/** One local Manager's status answer, or `undefined` when it did not answer in time. Only `stopImpact`
 *  is read. */
export interface LocalManagerStatus {
  space: string;
  status: { stopImpact?: unknown } | undefined;
}

const UNKNOWN = "Seats outside custody: unknown. The Manager did not answer.";

/** The seats each Manager's next stop ends, one line each, and a line for each Manager that did not
 *  answer. A seat its stop releases, or keeps state for, is not named: only the stop-impact row the
 *  Manager itself reports as `stop` says a seat is outside custody. */
export function seatsOutsideCustodyLines(managers: readonly LocalManagerStatus[]): string[] {
  const lines: string[] = [];
  for (const { space, status } of managers) {
    const agents = (status?.stopImpact as { agents?: unknown } | undefined)?.agents;
    if (!Array.isArray(agents)) {
      lines.push(`${space}: ${UNKNOWN}`);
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
 *  instance under its root, all at once, each bounded at `timeoutMs`. A Manager that refuses, cannot be
 *  reached or does not answer in time reads as `undefined`. Nothing is started or changed, and a damaged
 *  instance record at one root does not keep the other Managers from being asked. */
export async function readLocalManagerStatuses(timeoutMs = 3_000): Promise<LocalManagerStatus[]> {
  const spaces = loadMeshes().filter((mesh) => managerInstanceRecorded(mesh.root, mesh.space));
  return Promise.all(spaces.map(async ({ space, server }): Promise<LocalManagerStatus> => {
    try {
      const target = await resolveControlTarget({ space, server }, "control-caller-privileged", undefined, { onRefusal: "throw" });
      const reply = await askManager(NO_CLIENT, target.space, target.server, "managerStatus", undefined, target.auth, "owner", timeoutMs);
      return { space, status: reply.ok === true && reply.data !== null && typeof reply.data === "object" ? reply.data as { stopImpact?: unknown } : undefined };
    } catch {
      return { space, status: undefined };
    }
  }));
}
