/**
 * `session-steer` on the OpenCode 2.x seat (SPEC 13.22, revision 18): the owner's words handed once
 * to the owned session as a `steer` delivery, answered `queued` at the first native signal that names
 * the message id Cotal chose.
 *
 * Each send uses a fresh native message id, recorded before the `POST`. `queued` needs the `POST`
 * reply or `session.inbox.enqueued` naming that id in the owned session, whichever comes first. The
 * id is new, so OpenCode's reconcile of a known id can never answer for it. OpenCode gives no other
 * positive signal, so there is no `handed-over`: with neither within 10 s the lane answers unknown.
 *
 * Served only on a published stable release inside the range read, the version of the binary the
 * launch started, and only once the owned session is attached.
 */
import { SessionSteerRefused, SessionSteerUnserved, type MeshAgent, type SessionSteerDispatcher, type SessionSteerSignal } from "@cotal-ai/connector-core";
import { OpenCodeBodyError, OpenCodeHttpError, type OpenCodeApi } from "./opencode2-http.js";
import type { OpenCode2Event } from "./opencode2-types.js";
import { ownerMessageId } from "./sent-runs.js";

/** The published stable OpenCode tags read for this command: 2.1.2 to 2.6.5. There is no 2.6.2. */
export const SESSION_STEER_OPENCODE_RELEASES: ReadonlySet<string> = new Set([
  "2.1.2", "2.1.3", "2.1.4", "2.2.0", "2.2.1", "2.2.2", "2.2.3", "2.2.4", "2.2.5", "2.2.6", "2.2.7",
  "2.3.0", "2.3.1", "2.3.2", "2.4.0", "2.4.1", "2.4.2", "2.4.3", "2.4.4", "2.4.5", "2.4.6",
  "2.5.0", "2.5.1", "2.6.0", "2.6.1", "2.6.3", "2.6.4", "2.6.5",
]);
/** A version line with no prerelease or build suffix. */
const STABLE = /^(?:opencode(?:-native)?\s+)?v?(\d{1,5}\.\d{1,5}\.\d{1,5})$/i;

/** The release `version` names, when it is one this command serves; a prerelease never is. */
export function sessionSteerRelease(version: string | undefined): string | undefined {
  const release = STABLE.exec(version?.trim() ?? "")?.[1];
  return release && SESSION_STEER_OPENCODE_RELEASES.has(release) ? release : undefined;
}

/** The native item OpenCode admitted, as the `POST` reply and `session.inbox.enqueued` carry it. */
interface AdmittedItem {
  type?: unknown;
  delivery?: unknown;
  payload?: { text?: unknown; files?: unknown; agents?: unknown; skills?: unknown };
}

/** Whether the harness admitted other words than were sent, compared by name: the text by code
 *  point, the delivery mode, and any file, agent or skill added. */
export function admittedChanged(item: AdmittedItem, text: string): boolean {
  const p = item.payload ?? {};
  const added = (v: unknown) => Array.isArray(v) && v.length > 0;
  return p.text !== text || item.delivery !== "steer" || added(p.files) || added(p.agents) || added(p.skills);
}

/** A refusal OpenCode answers before its prompt hooks run: the session is closed, or the request
 *  body failed validation. Anything else may follow an effect: a hook's own refusal, and a session
 *  not found, which OpenCode can answer after its prompt hooks ran and a staged revert was committed. */
export function refusedBeforeHooks(e: unknown): boolean {
  if (!(e instanceof OpenCodeHttpError)) return false;
  // Matched on OpenCode's message text. If that text changes, the refusal reads as unknown, which is safe.
  if (e.status === 409 && e.tag === "ConflictError" && e.message.includes("Session is closed and read-only")) return true;
  return e.status === 400 && e.tag === "InvalidRequestError" && (e.kind === "Payload" || e.field === "sessionID");
}

/** The prompt hook's first step for a message: a session steer already posted goes in unchanged,
 *  whatever the sleep latch says, since the admission gate refused new ones before it was posted.
 *  Any other message throws while the seat is stopping or asleep, so OpenCode stores nothing. */
export function promptHookPassThrough(passThrough: ReadonlySet<string>, messageID: string, asleep: boolean): boolean {
  if (passThrough.has(messageID)) return true;
  if (asleep) throw new Error("opencode is asleep");
  return false;
}

export interface SessionSteer2Deps {
  api: OpenCodeApi;
  version: string | undefined;
  /** The owned session once attached, else undefined. */
  session(): string | undefined;
  /** The message ids of sends in flight: Cotal's own prompt hook passes them through unchanged. */
  readonly passThrough: Set<string>;
  /** Why the seat takes no new work now: stopping, quiescing or asleep. */
  asleep(): string | undefined;
  /** A send in flight counts as a native hook from just before its `POST` until OpenCode answers it,
   *  or, when the `POST` fails without an HTTP answer, until OpenCode reports the session idle. */
  hook(): () => void;
  /** Whether OpenCode reports `session` idle now. */
  idle(session: string): Promise<boolean>;
  /** The attached session was deleted, or its status could not be verified (`why`): its holds end
   *  without restoring presence. A turn end it deferred is published before the deletion's `offline`. */
  deleted?(why: SessionGone): Promise<void>;
}

export interface SessionSteer2 {
  readonly dispatcher: SessionSteerDispatcher;
  /** Each event the plugin's event loop reads. */
  event(ev: OpenCode2Event): void;
  /** The owned session may have attached or gone. */
  changed(): void;
  /** The adopted session cannot be shown to be alive: the steer refuses, and its holds end as at a deletion. */
  sessionUnverified(): void;
  /** How many sends hold the seat busy now. */
  inFlight(): number;
  /** Resolves true once no send holds the seat busy, or false when `ms` passes first. */
  settled(ms: number): Promise<boolean>;
}

/** Where the seat's execution stands: submitted and not started yet, running, or none. */
export type ExecutionState = "submitted" | "running" | undefined;

/** Whether an execution owns the seat's presence. Only a running one does: a submitted prompt has
 *  published nothing yet. The steer's indicator is raised and restored by this one rule. */
export const ownsPresence = (execution: ExecutionState): boolean => execution === "running";

/** The seat's presence while session steers may be in flight. A steer's own indicator is presence
 *  only (`working` on a seat no execution owns, and `idle` again after it), and never a turn
 *  boundary, so it ends no workflow turn. A turn end that came while a send was in flight is still a
 *  turn end. It goes out once the last send settles with no execution. While a later prompt is only
 *  submitted it waits: that prompt starting drops it, since its own end is then the boundary, and
 *  the submission being abandoned publishes it. An end whose meaning is still being asked waits and is
 *  dropped the same way. */
export class IdleGate {
  /** This gate raised `working` for a send, and owes the seat its `idle` back. */
  private raised = false;
  /** A turn that ended, whose end is not published yet, and why it failed. `asking` while {@link goesOn} answers. */
  private deferred: { failure?: string; asking?: boolean } | undefined;
  /** The session is gone: its `offline` decides presence, and the gate publishes nothing more. */
  private gone = false;
  constructor(
    private readonly inFlight: () => number,
    /** The turn end: `idle` through the turn boundary, with why the turn failed. */
    private readonly turnEnd: (failure?: string, turns?: "kept") => Promise<void>,
    /** A presence-only write, which is no turn boundary. */
    private readonly show: (status: "working" | "idle") => Promise<void>,
    /** Whether OpenCode begins another execution by itself after this end. Undefined when nothing has to be asked. */
    private readonly goesOn: () => Promise<"kept" | undefined> | undefined = () => undefined,
  ) {}
  /** A send was written. */
  acquired(execution: ExecutionState): void {
    if (ownsPresence(execution) || this.gone || this.raised) return;
    this.raised = true;
    void this.show("working");
  }
  /** A turn ended. With no send in flight its end is written now, through the same path as a
   *  deferred one, so {@link holdsEnd} and {@link released} cover it until it is written. */
  async turnEnded(failure?: string): Promise<void> {
    this.deferred = { failure };
    if (this.inFlight() === 0) await this.end();
  }
  /** A send settled. */
  settled(execution: ExecutionState): void {
    if (this.inFlight() > 0 || this.gone) return;
    const raised = this.raised;
    this.raised = false;
    if (ownsPresence(execution)) {
      this.deferred = undefined;
      return;
    }
    if (this.deferred && execution === undefined) void this.end();
    else if (raised) void this.show("idle");
  }
  /** A submitted prompt started: its own end is the boundary now, so a deferred end is dropped, and
   *  so are the prompts waiting for it, since that execution's end drives what waits. */
  executionStarted(): void {
    if (this.deferred) this.waiters.clear();
    this.deferred = undefined;
  }
  /** A submitted prompt was abandoned before it started, its turns already released: a deferred end
   *  goes out now if no send holds it. Returns that write, which {@link released} also gives. */
  submissionAbandoned(): Promise<void> {
    if (!this.deferred || this.gone || this.inFlight() > 0) return Promise.resolve();
    return this.end();
  }
  /** The turn end this gate last let out. A next prompt is posted only once it is written, so the
   *  boundary it writes cannot take that prompt's goals. */
  released(): Promise<void> {
    return this.ending;
  }
  /** Whether a turn end is deferred or still being written: no prompt may be posted until it is,
   *  or the end's boundary would take that prompt's goals. `onClear` runs once it is written. */
  holdsEnd(onClear: () => void): boolean {
    if (!this.deferred && !this.writing) return false;
    this.waiters.add(onClear);
    return true;
  }
  /** Whether the session is gone. It stays gone: nothing more is taken for it or posted into it. */
  get sessionClosed(): boolean {
    return this.gone;
  }
  private ending: Promise<void> = Promise.resolve();
  private writing: Promise<void> | undefined;
  private readonly waiters = new Set<() => void>();
  /** Let the deferred end out, once it is known what it means. An execution that starts before that drops it. */
  private end(): Promise<void> {
    const end = this.deferred!;
    if (end.asking) return this.ending;
    const answer = end.failure === undefined ? this.goesOn() : undefined;
    if (answer === undefined) return this.write();
    end.asking = true;
    return this.ending = answer.then((turns) => {
      if (this.deferred !== end) return undefined;
      end.asking = false;
      return this.inFlight() === 0 ? this.write(turns) : undefined; // else the send that came meanwhile lets it out
    });
  }
  private write(turns?: "kept"): Promise<void> {
    const failure = this.deferred?.failure;
    this.deferred = undefined;
    const ending: Promise<void> = this.turnEnd(failure, turns).finally(() => {
      if (this.writing !== ending) return; // a later end is being written, and its own write clears it
      this.writing = undefined;
      if (this.deferred) return;
      const waiting = [...this.waiters];
      this.waiters.clear();
      if (!this.gone) for (const w of waiting) w();
    });
    this.writing = ending;
    this.ending = ending;
    return ending;
  }
  /** The session was deleted. The steer's own indicator is dropped, and whatever settles after
   *  publishes nothing. A turn end it already deferred is a real one: it goes out now, as a turn end,
   *  before the seat's `offline`, which stays last. The prompts waiting for it are dropped unrun, and
   *  {@link sessionClosed} stays true, so the seat takes and posts nothing more into the session. */
  sessionGone(): Promise<void> {
    this.gone = true;
    this.waiters.clear();
    this.raised = false;
    return this.deferred ? this.write() : Promise.resolve();
  }
}

/** What managed adoption learns about the root it adopts: deleted before adoption, not provably
 *  alive because the record overflowed, or nothing known against it. */
export type RootStatus = "deleted" | "unverified" | "alive";
/** Why the seat's session ends its holds: it was deleted, or its status could not be verified. */
export type SessionGone = Exclude<RootStatus, "alive">;

/** Every session deletion seen before the seat's managed adoption, whatever the provisional binding
 *  holds, so the root it then adopts is known to be gone. Bounded: once an id is dropped the record is
 *  marked overflowed, and adoption fails closed. Only adoption reads and clears it, and it records
 *  nothing after. */
export class UnboundDeletions {
  private readonly ids: string[] = [];
  private overflowed = false;
  private closed = false;
  seen(id: string): void {
    if (this.closed || this.ids.includes(id)) return;
    this.ids.push(id);
    if (this.ids.length > 16) {
      this.ids.shift();
      this.overflowed = true;
    }
  }
  /** The seat adopted `id`. The record is cleared and stops recording. */
  adopted(id: string): RootStatus {
    const status: RootStatus = this.ids.includes(id) ? "deleted" : this.overflowed ? "unverified" : "alive";
    this.ids.length = 0;
    this.overflowed = false;
    this.closed = true;
    return status;
  }
}

/** Apply what managed adoption learned about its root: a deleted root is replayed to the steer as a
 *  deletion, an unverifiable one is refused with its own reason and logged, and either goes offline. */
export function applyRootStatus(
  root: RootStatus,
  sessionID: string,
  steer: Pick<SessionSteer2, "event" | "sessionUnverified">,
  offline: () => void,
  log: (msg: string) => void,
): void {
  if (root === "alive") return;
  if (root === "deleted") steer.event({ type: "session.deleted", data: { sessionID } } as OpenCode2Event);
  else {
    log("the session deletion record overflowed before adoption, so the adopted session's status could not be verified");
    steer.sessionUnverified();
  }
  offline();
}

/** The seat's own prompt from the moment it is posted until OpenCode delivers it or it is
 *  abandoned. OpenCode admits a prompt under the request's `id`, and reports that item as
 *  `session.inbox.delivered` or `session.inbox.cancelled` with the id as `inboxID`, in every release
 *  served (2.1.2 to 2.6.5). Only the delivery commits the prompt's turns and makes it running: an
 *  answered `POST` means only that the item was admitted, and an execution's start is session-wide.
 *  A cancellation or deletion before delivery abandons it. */
export class SubmittedPrompt {
  private current: Posted | undefined;
  /** A prompt is posted. `commit` surfaces its turns once it is delivered. Replaces any earlier record. */
  posted(session: string, inboxId: string, turnIds: string[], restore: () => void, commit: () => void): Posted {
    this.current = { session, inboxId, turnIds, restore, commit, state: "pending" };
    return this.current;
  }
  /** Whether a posted prompt still waits for its delivery. */
  pending(): boolean {
    return this.current !== undefined;
  }
  /** OpenCode delivered `inboxId` in `session`. For the held prompt its turns are committed, once,
   *  and true is returned; for any other item, false. */
  delivered(session: unknown, inboxId: unknown): boolean {
    const c = this.current;
    if (!c || session !== c.session || inboxId !== c.inboxId) return false;
    this.current = undefined;
    c.state = "delivered";
    c.commit();
    return true;
  }
  /** The prompt failed to post, or another submission replaced it. */
  clear(): void {
    if (this.current) this.current.state = "abandoned";
    this.current = undefined;
  }
  /** Abandon the held prompt, which will not run: any, or only the one `session` cancelled as
   *  `inboxId`. As a failed POST, its turns are released and never yield `done`; `after` then clears
   *  the execution, abandons the batch and lets a turn end that waited for it go out. Returns that
   *  turn end's write, or undefined when nothing was abandoned. */
  abandon(agent: Pick<MeshAgent, "releaseTurns" | "unsurfaceTurns">, after: () => Promise<void>, match?: { session: unknown; inboxId: unknown }): Promise<void> | undefined {
    const c = this.current;
    if (!c || (match && (match.session !== c.session || match.inboxId !== c.inboxId))) return undefined;
    this.current = undefined;
    c.state = "abandoned";
    agent.releaseTurns(c.turnIds);
    agent.unsurfaceTurns(c.turnIds);
    const ended = after();
    c.restore();
    return ended;
  }
}

/** One posted prompt, as {@link SubmittedPrompt} holds it. */
export interface Posted {
  session: string;
  inboxId: string;
  turnIds: string[];
  restore(): void;
  commit(): void;
  state: "pending" | "delivered" | "abandoned";
}

/** How long a stop waits for session-steer posts already sent: a graceful stop is killed after the
 *  runtime's 3 s grace. Quiesce never waits: it refuses while one is in flight. */
export const SESSION_STEER_STOP_MS = 1_000;

/** How long OpenCode has to answer a session-steer `POST`. */
export const SESSION_STEER_POST_MS = 10_000;
/** How often an unanswered `POST` asks OpenCode whether the session is idle. */
const IDLE_PROBE_MS = 2_000;

export function opencodeSessionSteer(deps: SessionSteer2Deps): SessionSteer2 {
  const release = sessionSteerRelease(deps.version);
  const waiting: Waiting = new Map();
  const held = new Set<{ session: string; release(): void }>();
  const settledWaiters = new Set<() => void>();
  let notify = (): void => {};
  let deleted: string | undefined;
  let unverified: string | undefined;
  const unsupported = (): string | undefined => {
    if (!release) return `session-steer serves published OpenCode releases 2.1.2 to 2.6.5, and this seat runs ${deps.version?.trim() || "an unknown version"}`;
    const session = deps.session();
    if (!session) return "the OpenCode session is not attached yet";
    if (session === deleted) return "the OpenCode session was deleted";
    if (session === unverified) return "the OpenCode session's status could not be verified";
    return undefined;
  };
  /** The session is gone or unverifiable: its holds end without restoring presence. */
  const endHolds = (id: string, why: SessionGone): void => {
    void deps.deleted?.(why);
    for (const h of [...held]) if (h.session === id) h.release();
    notify();
  };
  const admitted = (messageId: string, session: unknown, item: AdmittedItem | undefined): void => {
    const w = waiting.get(messageId);
    if (!w || session !== w.session || item?.type !== "user") return;
    w.done({ state: "queued", ...(admittedChanged(item, w.text) ? { changed: true } : {}) });
  };
  /** Hold the seat busy for one `POST`, and keep its message id passed through Cotal's prompt hook,
   *  which OpenCode can still run after the client stopped waiting. Released on OpenCode's answer, or
   *  on its idle report. */
  const hold = (session: string, messageId: string): { release(): void; unanswered(): void } => {
    const released = deps.hook();
    deps.passThrough.add(messageId);
    let probe: ReturnType<typeof setTimeout> | undefined;
    const entry = {
      session,
      release: () => {
        if (!held.delete(entry)) return;
        clearTimeout(probe);
        deps.passThrough.delete(messageId);
        released();
        if (held.size === 0) for (const w of [...settledWaiters]) w();
      },
    };
    held.add(entry);
    const ask = (): void => {
      if (!held.has(entry)) return;
      probe = setTimeout(() => void deps.idle(session).then((idle) => (idle ? entry.release() : ask()), ask), IDLE_PROBE_MS);
      probe.unref?.();
    };
    return { release: entry.release, unanswered: ask };
  };
  const dispatcher = sessionSteerDispatcher(deps, unsupported, waiting, admitted, hold, (f) => { notify = f; });
  return {
    dispatcher,
    event(ev) {
      if (ev.type === "session.deleted") {
        const id = (ev.data as { sessionID?: unknown } | undefined)?.sessionID;
        if (typeof id === "string" && id === deps.session()) {
          deleted = id;
          // A deleted session ends its holds: the probe, the pass-through id and the hook count. Its
          // `offline` decides presence, so the release restores nothing.
          endHolds(id, "deleted");
        }
        return;
      }
      if (ev.type !== "session.inbox.enqueued") return;
      const d = ev.data ?? {};
      if (typeof d.inboxID === "string") admitted(d.inboxID, d.sessionID, d.item as AdmittedItem | undefined);
    },
    changed: () => notify(),
    sessionUnverified() {
      const id = deps.session();
      if (!id) return;
      unverified = id;
      endHolds(id, "unverified");
    },
    inFlight: () => held.size,
    settled: (ms) => {
      if (held.size === 0) return Promise.resolve(true);
      return new Promise<boolean>((resolve) => {
        const done = (ok: boolean): void => { settledWaiters.delete(onSettled); clearTimeout(timer); resolve(ok); };
        const onSettled = (): void => done(true);
        settledWaiters.add(onSettled);
        const timer = setTimeout(() => done(false), ms);
        timer.unref?.();
      });
    },
  };
}

type Waiting = Map<string, { session: string; text: string; done(s: SessionSteerSignal): void }>;

/** The dispatcher. The `POST` runs until OpenCode answers it or its own time limit passes: the lane's
 *  abort detaches the waiter only. The message id stays passed through while the seat is held busy,
 *  so Cotal's prompt hook lets it in whatever the order of reply and event. */
function sessionSteerDispatcher(
  deps: SessionSteer2Deps,
  unsupported: () => string | undefined,
  waiting: Waiting,
  admitted: (messageId: string, session: unknown, item: AdmittedItem | undefined) => void,
  hold: (session: string, messageId: string) => { release(): void; unanswered(): void },
  watch: (f: () => void) => void,
): SessionSteerDispatcher {
  return {
    unsupported,
    refuseNow: () => deps.asleep(),
    reach: () => "next-request",
    as: () => "user",
    watch,
    send: ({ id, text }, _handedOver, signal) => new Promise<SessionSteerSignal>((resolve, reject) => {
      const session = deps.session();
      const cause = unsupported();
      if (!session || cause !== undefined) return reject(new SessionSteerUnserved(cause ?? "the OpenCode session is not attached"));
      const messageId = ownerMessageId(id);
      const detach = (): void => { waiting.delete(messageId); };
      // Listen first, then write: the enqueue event can come before the reply.
      waiting.set(messageId, { session, text, done: (s) => { detach(); resolve(s); } });
      signal.addEventListener("abort", detach, { once: true });
      const busy = hold(session, messageId);
      deps.api<{ data?: AdmittedItem & { id?: unknown; sessionID?: unknown } } | undefined>(
        `/api/session/${encodeURIComponent(session)}/prompt`,
        { method: "POST", body: JSON.stringify({ id: messageId, text, delivery: "steer" }) },
        SESSION_STEER_POST_MS,
        undefined,
        // The status line is OpenCode's answer and ends the hold; the body still decides the send.
        () => busy.release(),
      ).then(
        (reply) => {
          busy.release();
          if (reply?.data?.id === messageId) admitted(messageId, reply.data.sessionID, reply.data);
        },
        (e: unknown) => {
          // A received status is OpenCode's answer and releases the seat. A 2xx whose body was lost
          // is not a failure: the admission event decides, as for a body that names no matching item.
          if (e instanceof OpenCodeBodyError && e.status >= 200 && e.status < 300) return busy.release();
          // Any other failure, a time limit or a socket closed after the body went, leaves the
          // outcome open until OpenCode reports idle or deletes the session.
          if (e instanceof OpenCodeHttpError || e instanceof OpenCodeBodyError) busy.release();
          else busy.unanswered();
          if (!waiting.has(messageId)) return;
          detach();
          reject(refusedBeforeHooks(e) ? new SessionSteerRefused((e as Error).message) : e);
        },
      );
    }),
  };
}
