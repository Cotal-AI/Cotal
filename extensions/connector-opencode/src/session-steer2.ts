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
import { SessionSteerRefused, type SessionSteerDispatcher, type SessionSteerSignal } from "@cotal-ai/connector-core";
import { OpenCodeHttpError, type OpenCodeApi } from "./opencode2-http.js";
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
 *  not found, which OpenCode can answer after it stored the words. */
export function refusedBeforeHooks(e: unknown): boolean {
  if (!(e instanceof OpenCodeHttpError)) return false;
  if (e.status === 409 && e.tag === "ConflictError" && e.message.includes("Session is closed and read-only")) return true;
  return e.status === 400 && e.tag === "InvalidRequestError" && (e.kind === "Payload" || e.field === "sessionID");
}

/** The prompt hook's first step for a message: throw while the seat is stopping or asleep, before any
 *  pass-through, so OpenCode stores nothing; else whether the message is a session steer in flight,
 *  which goes in unchanged. */
export function promptHookPassThrough(passThrough: ReadonlySet<string>, messageID: string, asleep: boolean): boolean {
  if (asleep) throw new Error("opencode is asleep");
  return passThrough.has(messageID);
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
  /** A send in flight counts as a native hook from just before its `POST` until the `POST` settles. */
  hook(): () => void;
}

export interface SessionSteer2 {
  readonly dispatcher: SessionSteerDispatcher;
  /** Each event the plugin's event loop reads. */
  event(ev: OpenCode2Event): void;
  /** The owned session may have attached or gone. */
  changed(): void;
}

export function opencodeSessionSteer(deps: SessionSteer2Deps): SessionSteer2 {
  const release = sessionSteerRelease(deps.version);
  const waiting = new Map<string, { session: string; text: string; done(s: SessionSteerSignal): void }>();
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
  const dispatcher: SessionSteerDispatcher = {
    unsupported,
    refuseNow: () => deps.asleep(),
    reach: () => "next-request",
    watch: (changed) => { notify = changed; },
    send: ({ id, text }, _handedOver, signal) => new Promise<SessionSteerSignal>((resolve, reject) => {
      const session = deps.session();
      if (!session || unsupported() !== undefined) return reject(new SessionSteerRefused(unsupported() ?? "the OpenCode session is not attached"));
      const messageId = ownerMessageId(id);
      const end = (): void => { waiting.delete(messageId); deps.passThrough.delete(messageId); };
      // Listen first, then write: the enqueue event can come before the reply.
      waiting.set(messageId, { session, text, done: (s) => { end(); resolve(s); } });
      deps.passThrough.add(messageId);
      signal.addEventListener("abort", end, { once: true });
      const released = deps.hook();
      deps.api<{ data?: AdmittedItem & { id?: unknown; sessionID?: unknown } } | undefined>(
        `/api/session/${encodeURIComponent(session)}/prompt`,
        { method: "POST", body: JSON.stringify({ id: messageId, text, delivery: "steer" }), signal },
        10_000,
      ).then(
        (reply) => { if (reply?.data?.id === messageId) admitted(messageId, reply.data.sessionID, reply.data); },
        (e: unknown) => {
          if (!waiting.has(messageId)) return;
          end();
          reject(refusedBeforeHooks(e) ? new SessionSteerRefused((e as Error).message) : e);
        },
      ).finally(released);
    }),
  };
  return {
    dispatcher,
    event(ev) {
      if (ev.type === "session.deleted") {
        const id = (ev.data as { info?: { id?: unknown } } | undefined)?.info?.id;
        if (typeof id === "string" && id === deps.session()) { deleted = id; notify(); }
        return;
      }
      if (ev.type !== "session.inbox.enqueued") return;
      const d = ev.data ?? {};
      if (typeof d.inboxID === "string") admitted(d.inboxID, d.sessionID, d.item as AdmittedItem | undefined);
    },
    changed: () => notify(),
  };
}
