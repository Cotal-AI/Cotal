/** A gateway conversation's reading of its role queue. A conversation that holds a role claims a request
 *  only when its reader is about to read, so one that is idle, away or has no reader holds no copy that a
 *  worker of the same role could take. What waits unclaimed is counted from the queue itself. */
import type { MeshAgent } from "./agent.js";
import { logicPortOf } from "./agent-port-held.js";

const queued = new WeakMap<MeshAgent, number>();
const looks = new WeakMap<MeshAgent, Promise<number>>();
const delays = new WeakMap<MeshAgent, number>();

/** How often a woken-by-queue connection looks at its role queue while something waits or a read just
 *  happened, in milliseconds. */
export const ROLE_POLL_MS = 1_000;
/** The longest the look waits between two looks while nothing waits. The wait doubles from
 *  {@link ROLE_POLL_MS} after each empty look and starts over when a request is found, a read or wait
 *  begins, or the connection opens. */
export const ROLE_POLL_MAX_MS = 10_000;

const resetDelay = (agent: MeshAgent): void => { delays.delete(agent); };

/** Make `agent` claim role requests on demand from now on, ending a standing pull it opened and
 *  returning any request that pull had delivered and nobody took. On demand is the agent's own
 *  configuration (`AgentConfig.taskConsume`), so a connection that already says so, as a host's rehydrated
 *  one does, is left as it is; one that does not is switched, wherever it was found. A conversation that
 *  holds no role has nothing to claim. */
export async function adoptOnDemandRole(agent: MeshAgent): Promise<void> {
  if (agent.config.role === undefined || claimsOnDemand(agent)) return;
  resetDelay(agent);
  const switched = await logicPortOf(agent).call.useOnDemandRole();
  agent.config.taskConsume = "on-demand";
  if (switched) agent.releaseHeldRoles();
}

/** Whether `agent` is a role holder that claims on demand, as its configuration says. */
export const claimsOnDemand = (agent: MeshAgent): boolean => agent.config.taskConsume === "on-demand" && agent.config.role !== undefined;

/** Requests the last look found waiting on the role queue and not yet claimed. */
export const queuedRole = (agent: MeshAgent): number => queued.get(agent) ?? 0;

/** Look at the role queue and remember how many requests wait. Claims nothing. A look already running is
 *  shared, so two callers never have two in flight. A look that is not a `poll` is a read or a wait and
 *  starts the poll's wait over; a `poll` that finds nothing doubles it, up to {@link ROLE_POLL_MAX_MS}. */
export function refreshQueued(agent: MeshAgent, poll = false): Promise<number> {
  if (!claimsOnDemand(agent) || agent.stopping) return Promise.resolve(0);
  const running = looks.get(agent);
  if (running) return running;
  const look = (async () => {
    const waiting = await logicPortOf(agent).read.rolePending().catch(() => undefined);
    if (waiting !== undefined) queued.set(agent, waiting);
    const found = queuedRole(agent);
    if (poll && found === 0) delays.set(agent, Math.min((delays.get(agent) ?? ROLE_POLL_MS) * 2, ROLE_POLL_MAX_MS));
    else resetDelay(agent);
    return found;
  })().finally(() => looks.delete(agent));
  looks.set(agent, look);
  return look;
}

/** Look at the role queue again and again until the returned function is called: `enabled` says whether
 *  this look is wanted now (no look is made when it is not), and `then` gets what each look found. The
 *  wait between looks backs off while nothing waits ({@link refreshQueued}). */
export function watchQueue(agent: MeshAgent, enabled: () => boolean, then: (waiting: number) => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let done = false;
  const next = (): void => {
    if (done) return;
    timer = setTimeout(() => {
      void (enabled() && !agent.stopping ? refreshQueued(agent, true).then(then) : Promise.resolve()).finally(next);
    }, delays.get(agent) ?? ROLE_POLL_MS);
    timer.unref?.();
  };
  next();
  return () => { done = true; clearTimeout(timer); };
}

/** What a `cotal_inbox` read does for a role holder that claims on demand: a clearing read claims the
 *  next waiting request, a peek only counts what waits. Returns `notes` with a line naming a claim that
 *  failed or the requests a peek left unclaimed, `release`, which gives back a claimed request the read
 *  did not show, so no copy stays held when the read returns, and `claimed`, whether a request was
 *  claimed. */
export async function readRole(agent: MeshAgent, clears: boolean, peek: boolean, notes: string[]): Promise<{ release: () => void; notes: string; claimed: boolean }> {
  const joined = (more: string) => [...notes, more].filter(Boolean).join("\n");
  const none = { release: () => {}, notes: joined(""), claimed: false };
  if (!claimsOnDemand(agent)) return none;
  const role = agent.config.role;
  resetDelay(agent);
  if (clears) {
    let claimed = false;
    const failed = await logicPortOf(agent).call.pullRole(1).then((n) => { claimed = n > 0; return ""; }, (e: Error) => `Could not claim a request for @${role}: ${e.message}`);
    await refreshQueued(agent);
    return { release: () => agent.releaseHeldRoles(), notes: joined(failed), claimed };
  }
  const waiting = peek ? await refreshQueued(agent) : 0;
  return { ...none, notes: joined(waiting ? `${waiting} request${waiting === 1 ? "" : "s"} for @${role} wait${waiting === 1 ? "s" : ""} unclaimed. Read with cotal_inbox to claim ${waiting === 1 ? "it" : "one"}.` : "") };
}

/** Run one read over the inbox. When the request it claimed was refused, so it has nothing to show while
 *  another waits behind it, claim the next one and read again, up to `rounds` more times. */
export async function rereadRole<T extends { offered: readonly unknown[] }>(agent: MeshAgent, claimed: boolean, signal: AbortSignal | undefined, read: () => Promise<T>, rounds = 8): Promise<T> {
  let result = await read();
  for (let more = 0; claimed && !result.offered.length && more < rounds && !signal?.aborted && await claimNext(agent); more++) result = await read();
  return result;
}

async function claimNext(agent: MeshAgent): Promise<boolean> {
  if (!claimsOnDemand(agent) || agent.inboxCount() > 0 || await refreshQueued(agent) === 0) return false;
  return await logicPortOf(agent).call.pullRole(1).catch(() => 0) > 0;
}
