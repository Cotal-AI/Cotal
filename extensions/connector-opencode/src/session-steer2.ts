/**
 * `session-steer` on the OpenCode 2.x seat (SPEC 13.22, revision 17): the owner's words handed once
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
import { SessionSteerRefused, SessionSteerUnserved, type SessionSteerDispatcher, type SessionSteerSignal } from "@cotal-ai/connector-core";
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
}

export interface SessionSteer2 {
  readonly dispatcher: SessionSteerDispatcher;
  /** Each event the plugin's event loop reads. */
  event(ev: OpenCode2Event): void;
  /** The owned session may have attached or gone. */
  changed(): void;
  /** How many sends hold the seat busy now. */
  inFlight(): number;
  /** Resolves true once no send holds the seat busy, or false when `ms` passes first. */
  settled(ms: number): Promise<boolean>;
}

/** The seat's `idle` while session steers may be in flight: a turn's end publishes idle only when no
 *  send is in flight, and one it held back goes out when the last send settles. */
export class IdleGate {
  private held = false;
  constructor(
    private readonly inFlight: () => number,
    private readonly publish: () => Promise<void>,
    private readonly publishWorking: () => Promise<void>,
  ) {}
  /** A send was written. Its last release shows `idle` again unless a turn runs then. Only an idle
   *  seat shows `working` for it: a running turn publishes its own status, `waiting` included. */
  acquired(running: boolean): void {
    this.held = true;
    if (!running) void this.publishWorking();
  }
  /** A turn ended. */
  async turnEnded(): Promise<void> {
    if (this.inFlight() > 0) this.held = true;
    else await this.publish();
  }
  /** A send settled. `running` says a turn runs again, which publishes its own status. */
  settled(running: boolean): void {
    if (!this.held || this.inFlight() > 0) return;
    this.held = false;
    if (!running) void this.publish();
  }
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
  const unsupported = (): string | undefined => {
    if (!release) return `session-steer serves published OpenCode releases 2.1.2 to 2.6.5, and this seat runs ${deps.version?.trim() || "an unknown version"}`;
    const session = deps.session();
    if (!session) return "the OpenCode session is not attached yet";
    if (session === deleted) return "the OpenCode session was deleted";
    return undefined;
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
          // A deleted session ends its holds: the probe, the pass-through id and the hook count.
          for (const h of [...held]) if (h.session === id) h.release();
          notify();
        }
        return;
      }
      if (ev.type !== "session.inbox.enqueued") return;
      const d = ev.data ?? {};
      if (typeof d.inboxID === "string") admitted(d.inboxID, d.sessionID, d.item as AdmittedItem | undefined);
    },
    changed: () => notify(),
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
