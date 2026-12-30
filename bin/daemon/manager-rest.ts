/** A Manager that runs its agents in its own process ends them when it stops: on macOS and Windows, and for a seat
 *  without a custodian. Such a Manager moves while its agents sleep. They go to sleep between two turns, the Manager
 *  moves, and they wake in their conversations. */
import { readdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { withIdpSessionDir } from "@cotal-ai/auth";
import { readRestRecord, restAgents, wakeRested, type Holder, type RestDeps, type RestHost } from "@cotal-ai/cli/update-rest";
import { resolveControlTarget, seatRecordPath, type ControlTarget } from "@cotal-ai/workspace";
import { askManager, sharedConnection, type SharedConnection } from "@cotal-ai/workspace/control";
import type { Live } from "./manager.js";
import type { MoverDeps, QuietPeriod } from "./manager-move.js";
import { ManagerUnit, type ManagerChild } from "./manager-unit.js";

/** How long one sign-in is used. It lasts five minutes. */
const SIGN_IN_USED_MS = 120_000;
const LIST_MS = 20_000;
/** The time between two looks at agents that are all idle. */
const SETTLE_LOOK_MS = 20_000;
/** The time between two looks at agents that hold the move. */
const AGAIN_MS = 300_000;
/** How long sleeping agents wait for one that began a turn meanwhile, and for the move itself. */
const ASLEEP_MS = 120_000;
/** How long the rollback of a failed move goes before the wake. The Manager may refuse a wake until it is confirmed. */
const ROLLBACK_MS = 30_000;
/** The first tries again after a wake that did not come about, before one every {@link AGAIN_MS}. */
const WAKE_AGAIN_MS = [15_000, 60_000];
/** After agents slept for a move that did not come about. */
const AFTER_FAILED_MOVE_MS = 3_600_000;
/** How long status names a reason: until the next look has had its idle minute. */
const NOTE_MS = AGAIN_MS + 90_000;
const NAMED_REASONS = 3;

/** The requests of one rest or one wake. `end` closes their connection. */
export interface ManagerAsker {
  readonly ask: RestDeps["ask"];
  readonly end: () => void;
}

/** How the service talks to a hosted Manager about its agents. */
export interface RestPorts {
  readonly asker: (space: string, instanceId: string) => ManagerAsker;
  readonly reopens: RestDeps["reopens"];
}

interface SignIn {
  readonly at: number;
  readonly target: Promise<ControlTarget>;
  readonly connection: SharedConnection;
  inUse: number;
}

/** Asks one hosted Manager as the account this service is signed in with. A space admits 60 connects a minute from that
 *  account's CLI, which the person uses as well, so the requests about many agents go over one connection. */
export function hostedAsker(home: string): RestPorts["asker"] {
  return (space, instanceId) => {
    let current: SignIn | undefined;
    /** A connection closes once its last request has its answer. */
    const end = (): void => {
      const last = current;
      current = undefined;
      if (last?.inUse === 0) void last.connection.close().catch(() => {});
    };
    return { end, ask: (command, args, timeoutMs) => withIdpSessionDir(home, async () => {
      if (current && Date.now() - current.at >= SIGN_IN_USED_MS) end();
      const signIn = current ??= {
        at: Date.now(), connection: sharedConnection(), inUse: 0,
        target: resolveControlTarget({ space }, "control-caller-admin", instanceId, { onRefusal: "throw", readOnly: true }),
      };
      signIn.inUse++;
      try {
        const { server, auth } = await signIn.target.catch((error: unknown) => { if (current === signIn) current = undefined; throw error; });
        return await askManager({ versionSkew: text => text, roster: async () => [] }, space, server, command, args, auth, auth.bearer ? "owner" : "any", timeoutMs, { instanceId, connection: signIn.connection });
      } finally {
        signIn.inUse--;
        if (current !== signIn && signIn.inUse === 0) void signIn.connection.close().catch(() => {});
      }
    }) };
  };
}

interface Resting {
  readonly child: ManagerChild;
  /** Agents go to sleep or wake at this moment. */
  task?: Promise<void>;
  quiet?: QuietPeriod;
  /** Since when all agents sleep and the move is due. */
  asleepSince?: number;
  /** When the move that the agents slept for was tried. */
  tried?: number | undefined;
  lookAt?: number;
  wakeAt?: number;
  /** How often in a row a wake left an agent asleep. */
  wakeMisses?: number;
}

export type AgentRest = ReturnType<typeof createAgentRest>;

const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** When the present sleep of an agent began, as the Manager's own record says. */
function sleepStart({ root, space }: RestHost, lifecycleUid: string): number | undefined {
  try {
    for (const file of readdirSync(dirname(seatRecordPath(root, space, "-"))).filter(name => name.endsWith(".json"))) {
      const record = JSON.parse(readFileSync(seatRecordPath(root, space, file.slice(0, -".json".length)), "utf8")) as
        { state?: unknown; sleep?: { at?: unknown }; agent?: { identity?: { lifecycleUid?: unknown } } } | null;
      if (record?.agent?.identity?.lifecycleUid === lifecycleUid && (record.state === "asleep" || record.state === "waking"))
        return typeof record.sleep?.at === "number" ? record.sleep.at : undefined;
    }
  } catch { /* An unreadable record names no sleep. */ }
  return undefined;
}

export function createAgentRest(d: MoverDeps, clock: () => number, makeQuiet: () => QuietPeriod, preflight: (space: string) => Promise<{ reason: string } | undefined>) {
  const states = new WeakMap<Live, Resting>();
  /** Managers from before the question whether an agent could sleep. */
  const older = new WeakSet<ManagerChild>();
  const stateOf = (l: Live, child: ManagerChild): Resting => {
    const known = states.get(l);
    if (known?.child === child) return known;
    const fresh: Resting = { child, ...(known?.task ? { task: known.task } : {}), ...(known?.tried === undefined ? {} : { tried: known.tried }) };
    states.set(l, fresh);
    return fresh;
  };
  const gone = (l: Live, child: ManagerChild): boolean => d.closed() || d.held() || l.stopping || l.child !== child;
  const hostOf = (space: string): RestHost => ({ space, root: d.root(space), targetVersion: d.version });
  const run = (l: Live, state: Resting, work: () => Promise<void>): void => {
    state.task = work().catch((error: unknown) => {
      state.lookAt = clock() + AGAIN_MS;
      state.wakeAt = clock() + WAKE_AGAIN_MS[0]!;
      console.log(`machine daemon: hosted Manager for ${l.view.space} could not rest its agents. ${d.reason(error)}`);
    }).finally(() => { state.task = undefined; d.notify(); });
  };
  const note = (l: Live, child: ManagerChild, kind: "custodied" | "asleep", next: string): void => {
    if (l.child === child) l.moveBlock = { child, kind, until: clock() + NOTE_MS, next };
  };
  const waits = (l: Live, child: ManagerChild, reasons: readonly string[]): void => {
    const more = reasons.length - NAMED_REASONS;
    note(l, child, "custodied", `The Manager moves to the installed version when its agents can sleep for a moment. It waits, because: ${reasons.slice(0, NAMED_REASONS).join("; ")}${more > 0 ? `; and ${more} more` : ""}.`);
  };
  /** Whether a record names agents that sleep for the service, or what a person reads when that cannot be told. */
  const recordLeft = (space: string): boolean | string => {
    try { return readRestRecord(hostOf(space)) !== undefined; }
    catch (error) { return `Agents that an update put to sleep may still be asleep: ${d.reason(error)}. \`cotal ps\` lists them, and \`cotal wake <name>\` wakes one. Remove the file when they are awake.`; }
  };

  const wake = async (l: Live, state: Resting, ask: RestDeps["ask"]): Promise<void> => {
    const { space } = l.view, host = hostOf(space);
    state.asleepSince = undefined;
    const { awake, asleep } = await wakeRested(host, { ask, pause, sleepStart: async uid => sleepStart(host, uid) });
    const reasons = asleep.slice(0, NAMED_REASONS).map(({ reason }) => reason).join("; ");
    console.log(`machine daemon: ${awake.length} agent(s) on the hosted Manager for ${space} are awake again${asleep.length > 0 ? `, ${asleep.length} still asleep: ${reasons}` : ""}`);
    if (asleep.length === 0) { state.wakeMisses = 0; return; }
    const misses = state.wakeMisses ?? 0;
    state.wakeMisses = misses + 1;
    state.wakeAt = clock() + (WAKE_AGAIN_MS[misses] ?? AGAIN_MS);
    note(l, state.child, "asleep", `Still asleep: ${reasons}. \`cotal wake <name>\` wakes one. The background service tries again by itself.`);
  };

  const sleep = async (l: Live, state: Resting, ask: RestDeps["ask"], seatUids: readonly string[], current: () => boolean): Promise<void> => {
    const { space } = l.view, { child } = state, host = hostOf(space);
    const ended = () => gone(l, child);
    const listed = await ask("ps", undefined, LIST_MS);
    const own = new Set((Array.isArray(listed.data) ? listed.data as ({ lifecycleUid?: unknown } | null)[] : []).map(row => row?.lifecycleUid));
    state.lookAt = clock() + AGAIN_MS;
    // The Manager also ends an agent that this account's list does not show.
    if (!listed.ok || seatUids.some(uid => !own.has(uid))) {
      state.quiet = undefined;
      waits(l, child, [listed.ok ? "it also runs agents that this computer's sign-in cannot put to sleep" : "the list of its agents could not be read"]);
      return;
    }
    let settling = false, end = Infinity;
    const outcome = await restAgents(host, {
      ask, reopens: d.rest!.reopens, watched: false, out: () => {},
      pause: async ms => { await pause(ms); return ended() || clock() >= end; },
      before: async blind => {
        if (blind.length > 0) return `it is not known whether ${blind.join(", ")} would lose work outside a turn`;
        if (end !== Infinity) return undefined;
        settling = !(state.quiet ??= makeQuiet()).observe(true, clock());
        if (settling) return "its agents have not been idle for a minute";
        if (child instanceof ManagerUnit && !await child.takesChanges()) return "it does not take changes from this background service";
        const blocked = await preflight(space);
        if (blocked) return blocked.reason;
        if (ended() || !current()) return "the background service deferred the move";
        end = clock() + ASLEEP_MS;
        return undefined;
      },
    });
    if (outcome.kind === "asleep") { state.asleepSince = clock(); return; }
    if (settling) { state.lookAt = clock() + SETTLE_LOOK_MS; return; }
    state.quiet = undefined;
    if (outcome.kind === "older") older.add(child);
    else waits(l, child, "holders" in outcome ? outcome.holders.map(({ reason }: Holder) => reason) : ["the list of its agents could not be read"]);
    // Those that sleep already do not wait for the others.
    if (!ended() && recordLeft(space) === true) await wake(l, state, ask);
  };

  return {
    /** Once per tick of an answering Manager. Wakes what a finished move, a failed one or an earlier service left asleep.
     *  A rollback that the Manager never confirms does not keep them asleep.
     *  True while agents go to sleep or wake: the Manager is left alone then. */
    step(l: Live, child: ManagerChild, moved: boolean): boolean {
      const state = stateOf(l, child), now = clock(), { space, instanceId } = l.view;
      if (state.task) return true;
      if (!d.rest || !instanceId || gone(l, child) || now < (state.wakeAt ?? 0)) return false;
      if (d.attempts.has(child) && state.tried !== undefined && now - state.tried < ROLLBACK_MS) return false;
      const due = state.asleepSince !== undefined && now - state.asleepSince < ASLEEP_MS && now >= (l.moveRetryAt ?? 0);
      if (!moved && due) return false;
      const left = recordLeft(space);
      if (typeof left === "string") note(l, child, "asleep", left);
      if (left !== true) { state.asleepSince = undefined; return false; }
      if (!moved) state.lookAt = now + (state.tried !== undefined || state.asleepSince !== undefined ? AFTER_FAILED_MOVE_MS : AGAIN_MS);
      state.tried = undefined;
      const { ask, end } = d.rest.asker(space, instanceId);
      run(l, state, () => wake(l, state, ask).finally(end));
      return true;
    },
    /** Put the agents of a Manager to sleep that would end with it, once all of them have been idle for a minute. */
    begin(l: Live, child: ManagerChild, seatUids: readonly string[], current: () => boolean): void {
      const state = stateOf(l, child), { space, instanceId } = l.view;
      if (!d.rest || state.task || older.has(child) || !instanceId || !current() || clock() < Math.max(state.lookAt ?? 0, l.moveRetryAt ?? 0)) return;
      if (typeof recordLeft(space) === "string") return;
      const { ask, end } = d.rest.asker(space, instanceId);
      run(l, state, () => sleep(l, state, ask, seatUids, current).finally(end));
    },
    /** Whether the agents sleep for the move, which then needs no quiet minute. */
    asleep: (l: Live, child: ManagerChild): boolean => stateOf(l, child).asleepSince !== undefined,
    /** The move is tried now, once. Whatever comes of it, the agents wake on the Manager that answers next. */
    trying(l: Live, child: ManagerChild): void {
      const state = stateOf(l, child);
      if (state.asleepSince === undefined) return;
      state.asleepSince = undefined;
      state.tried = clock();
    },
  };
}
