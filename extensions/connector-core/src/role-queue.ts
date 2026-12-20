/** A gateway conversation's reading of its role queue. A conversation that holds a role claims a request
 *  only when its reader is about to show it, so one that is idle, away or has no reader holds no copy that a
 *  worker of the same role could take. What waits unclaimed is counted from the queue itself. */
import type { InboxScope, MeshAgent } from "./agent.js";
import { logicPortOf } from "./agent-port-held.js";
import { ok, type ToolResult } from "./tool-specs-shared.js";

const queued = new WeakMap<object, number>();
const looks = new WeakMap<MeshAgent, Promise<number>>();
const delays = new WeakMap<MeshAgent, number>();
const switches = new WeakMap<MeshAgent, Promise<void>>();
const emptyReads = new WeakSet<object>();

/** How often a woken-by-queue connection looks at its role queue while something waits or a read just
 *  happened, in milliseconds. */
export const ROLE_POLL_MS = 1_000;
/** The longest the look waits between two looks while nothing waits. The wait doubles from
 *  {@link ROLE_POLL_MS} after each empty look and starts over when a request is found, a read or wait
 *  begins, or the connection opens. */
export const ROLE_POLL_MAX_MS = 10_000;
/** The room a reply must have left in its window before a read claims a request, in characters: about the
 *  least one request renders to, with its sender and ids. A request's size is unknown until it is claimed,
 *  so a read with less room claims none and leaves every request on the queue. */
const ROLE_ROOM_CHARS = 300;

const resetDelay = (agent: MeshAgent): void => { delays.delete(agent); };

/** Make `agent` claim role requests on demand from now on, ending a standing pull it opened and
 *  returning any request that pull had delivered and nobody took. On demand is the agent's own
 *  configuration (`AgentConfig.taskConsume`), so a connection that already says so, as a host's rehydrated
 *  one does, is left as it is; one that does not is switched, wherever it was found. A conversation that
 *  holds no role has nothing to claim. The switch runs once: every call made while it runs waits for it. */
export function adoptOnDemandRole(agent: MeshAgent): Promise<void> {
  if (agent.config.role === undefined || claimsOnDemand(agent)) return Promise.resolve();
  let running = switches.get(agent);
  if (!running) {
    resetDelay(agent);
    running = (async () => {
      const switched = await logicPortOf(agent).call.useOnDemandRole();
      agent.config.taskConsume = "on-demand";
      if (switched) agent.releaseHeldRoles();
    })().finally(() => switches.delete(agent));
    switches.set(agent, running);
  }
  return running;
}

/** Whether `agent` is a role holder that claims on demand, as its configuration says. */
export const claimsOnDemand = (agent: MeshAgent): boolean => agent.config.taskConsume === "on-demand" && agent.config.role !== undefined;

/** Requests the last look found waiting on the role queue and not yet claimed. */
export const queuedRole = (agent: object): number => queued.get(agent) ?? 0;

/** The role requests `agent` holds in scope without having taken them. */
const heldKeys = (agent: MeshAgent, scope: InboxScope): string[] => {
  const shown = new Set(agent.peekInbox(scope).map((i) => i.recvKey));
  return agent.inboxKeys(scope).filter((key) => !shown.has(key));
};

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
export function watchQueue(agent: MeshAgent, enabled: () => boolean, then: (waiting: number) => unknown): () => void {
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

/** Claim one waiting request. The request stops counting as waiting before its copy can arrive, so a wake the
 *  arrival causes counts it once. An empty answer means the queue's count belonged to another holder, so the
 *  count is forgotten until the next look. Returns how many copies arrived. */
async function claimOne(agent: MeshAgent): Promise<number> {
  resetDelay(agent);
  queued.set(agent, Math.max(0, queuedRole(agent) - 1));
  const pulled = await logicPortOf(agent).call.pullRole(1);
  if (pulled === 0) queued.set(agent, 0);
  return pulled;
}

/** What a peek says about the role queue: how many requests wait unclaimed. A peek claims nothing. */
export async function peekRoleNote(agent: MeshAgent): Promise<string> {
  if (!claimsOnDemand(agent)) return "";
  const waiting = await refreshQueued(agent);
  return waiting ? `${waiting} request${waiting === 1 ? "" : "s"} for @${agent.config.role} wait${waiting === 1 ? "s" : ""} unclaimed. Read with cotal_inbox to claim ${waiting === 1 ? "it" : "one"}.` : "";
}

/** One claim inside a read, for a role holder that claims on demand. It claims only when a take may be
 *  asked now, nothing is held already and `fits` says the reply has room left. Returns the receive keys of
 *  what it claimed, and what went wrong when the claim failed. */
export async function claimRole(agent: MeshAgent, scope: InboxScope, fits: () => number): Promise<{ keys: string[]; error?: string }> {
  if (!claimsOnDemand(agent) || scope === "pull-only" || !agent.mayAskTakes() || heldKeys(agent, scope).length > 0 || fits() < ROLE_ROOM_CHARS) return { keys: [] };
  try {
    await claimOne(agent);
  } catch (e) {
    return { keys: [], error: `Could not claim a request for @${agent.config.role}: ${(e as Error).message}` };
  }
  return { keys: heldKeys(agent, scope) };
}

/** What a read gives back when it ends: the requests it claimed and did not take go back to the queue, and
 *  the count of what waits is looked at again. A peek claims nothing and has just looked, so it only answers.
 *  `empty` marks a result that found nothing and had nothing to say, which a wait may read past. */
export async function endRoleRead(agent: MeshAgent, text: string, opts: { peek?: boolean; empty?: boolean } = {}): Promise<ToolResult> {
  if (!opts.peek && claimsOnDemand(agent)) {
    agent.releaseHeldRoles();
    await refreshQueued(agent);
  }
  const result = ok(text);
  if (opts.empty) emptyReads.add(result);
  return result;
}

/** Give back what a read that threw had claimed. */
export async function abandonRoleRead(agent: MeshAgent): Promise<void> {
  if (!claimsOnDemand(agent)) return;
  agent.releaseHeldRoles();
  await refreshQueued(agent);
}

/** For a wait or a background wake: claim one waiting request so what follows has a request to show, not a
 *  count that another holder's copy may still be behind. Claims nothing while a take may not be asked, or when
 *  `waiting`, the count a look just found, is none. A copy that arrives after `caller` no longer wants it is
 *  returned. Resolves true when a request is held for the caller. */
export async function claimForWake(agent: MeshAgent, caller?: { wanted(): boolean }, waiting?: number): Promise<boolean> {
  const wanted = (): boolean => !agent.stopping && (caller?.wanted() ?? true);
  if (!wanted() || !agent.mayAskTakes()) return false;
  if ((waiting ?? await refreshQueued(agent)) === 0) return false;
  if (await claimOne(agent).catch(() => 0) === 0) return false;
  if (wanted()) return true;
  await abandonRoleRead(agent);
  return false;
}

/** Whether a read's result is one {@link endRoleRead} marked empty. */
export const isEmptyRead = (result: object): boolean => emptyReads.has(result);
