/** A gateway conversation's reading of its role queue. A conversation that holds a role claims a request
 *  only when its reader is about to show it, so one that is idle, away or has no reader holds no copy that a
 *  worker of the same role could take. What waits unclaimed is counted from the queue itself. */
import type { InboxScope, MeshAgent } from "./agent.js";
import { logicPortOf } from "./agent-port-held.js";
import { ok, type ToolResult } from "./tool-specs-shared.js";

const queued = new WeakMap<object, number>();
const looks = new WeakMap<MeshAgent, Promise<number>>();
const delays = new WeakMap<MeshAgent, number>();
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

/** The refusal for a connection a host handed over that holds a role without claiming it on demand, or
 *  undefined when it is fine. Its standing pull may already hold a copy another holder of the role could take,
 *  so it is stopped as a handoff stop does, which returns every copy at once, and then closed by its host. A
 *  conversation that holds no role claims nothing. */
export async function onDemandRefusal(close: () => Promise<unknown>, agent: MeshAgent): Promise<string | undefined> {
  if (agent.config.role === undefined || claimsOnDemand(agent)) return undefined;
  await agent.suspendForHandoff().catch(() => {});
  await close().catch(() => {});
  return `this connection holds the role "${agent.config.role}" but its AgentConfig.taskConsume is not "on-demand". ` +
    'A GatewayHost must set taskConsume: "on-demand" in the configuration of every connection it opens or finds with a role. The connection was disconnected.';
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

/** Claim one waiting request. An empty answer means the queue's count belonged to another holder, so the
 *  count is forgotten until the next look. Returns how many copies arrived. */
async function claimOne(agent: MeshAgent): Promise<number> {
  resetDelay(agent);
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

/** For a wait: claim one waiting request so the wait ends with a request to show, not with a count that
 *  another holder's copy may still be behind. Claims nothing while a take may not be asked, or when
 *  `waiting`, the count a look just found, is none. A copy that arrives once the wait has ended without it
 *  goes back to the queue. Resolves true when a request is held for the wait. */
export async function claimForWake(agent: MeshAgent, caller: { wanted(): boolean }, waiting?: number): Promise<boolean> {
  const wanted = (): boolean => !agent.stopping && caller.wanted();
  if (!wanted() || !agent.mayAskTakes()) return false;
  if ((waiting ?? await refreshQueued(agent)) === 0) return false;
  if (await claimOne(agent).catch(() => 0) === 0) return false;
  if (wanted()) return true;
  await abandonRoleRead(agent);
  return false;
}

/** Whether a read's result is one {@link endRoleRead} marked empty. */
export const isEmptyRead = (result: object): boolean => emptyReads.has(result);
