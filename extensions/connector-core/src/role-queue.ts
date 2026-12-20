/** A gateway conversation's reading of its role queue. A conversation that holds a role claims a request
 *  only when its reader is about to read, so one that is idle, away or has no reader holds no copy that a
 *  worker of the same role could take. What waits unclaimed is counted from the queue itself. */
import type { MeshAgent } from "./agent.js";
import { logicPortOf } from "./agent-port-held.js";

const onDemand = new WeakSet<MeshAgent>();
const queued = new WeakMap<MeshAgent, number>();

/** How often a woken-by-queue connection looks at its role queue, in milliseconds. */
export const ROLE_POLL_MS = 1_000;

/** Make `agent` claim role requests on demand from now on, ending a standing pull it opened and
 *  returning any request that pull had delivered and nobody took. A conversation that holds no role
 *  has nothing to claim. */
export async function adoptOnDemandRole(agent: MeshAgent): Promise<void> {
  await logicPortOf(agent).call.useOnDemandRole();
  onDemand.add(agent);
  agent.releaseHeldRoles();
}

/** Whether `agent` is a role holder that claims on demand. */
export const claimsOnDemand = (agent: MeshAgent): boolean => onDemand.has(agent) && agent.config.role !== undefined;

/** Requests the last look found waiting on the role queue and not yet claimed. */
export const queuedRole = (agent: MeshAgent): number => queued.get(agent) ?? 0;

/** Look at the role queue once and remember how many requests wait. Claims nothing. */
export async function refreshQueued(agent: MeshAgent): Promise<number> {
  if (!claimsOnDemand(agent) || agent.stopping) return 0;
  const waiting = await logicPortOf(agent).read.rolePending().catch(() => undefined);
  if (waiting !== undefined) queued.set(agent, waiting);
  return queuedRole(agent);
}

/** What a `cotal_inbox` read does for a role holder that claims on demand: a clearing read claims the
 *  next waiting request, a peek only counts what waits. Returns `notes` with a line naming a claim that
 *  failed or the requests a peek left unclaimed, and `release`, which gives back a claimed request the
 *  read did not show, so no copy stays held when the read returns. */
export async function readRole(agent: MeshAgent, clears: boolean, peek: boolean, notes: string[]): Promise<{ release: () => void; notes: string }> {
  const joined = (more: string) => [...notes, more].filter(Boolean).join("\n");
  const none = { release: () => {}, notes: joined("") };
  if (!claimsOnDemand(agent)) return none;
  const role = agent.config.role;
  if (clears) {
    const failed = await logicPortOf(agent).call.pullRole(1).then(() => "", (e: Error) => `Could not claim a request for @${role}: ${e.message}`);
    queued.set(agent, 0);
    return { release: () => agent.releaseHeldRoles(), notes: joined(failed) };
  }
  const waiting = peek ? await refreshQueued(agent) : 0;
  return { ...none, notes: joined(waiting ? `${waiting} request${waiting === 1 ? "" : "s"} for @${role} wait${waiting === 1 ? "s" : ""} unclaimed. Read with cotal_inbox to claim ${waiting === 1 ? "it" : "one"}.` : "") };
}
