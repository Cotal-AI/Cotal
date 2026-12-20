/**
 * `session-steer` on a Jcode seat (SPEC 13.22, revision 17): the owner's words handed once to the
 * seat's session as an id-bearing `soft_interrupt`, answered at the injection event that names the id.
 *
 * The states use disjoint signals, each for the bound session with the id in `client_ids`:
 * `turn-started` is `soft_interrupt_injected` at `point: "turn_start"`, the idle pickup the daemon
 * sends after it set the words as the turn's input; `inserted` is the same event at `B`, `C` or `D`,
 * where the daemon added them to the turn's history. Any other point proves neither. The bridge's
 * reply to that request is `handed-over`: it proves the bridge received the words, not that the
 * daemon queued them. The reply is tracked apart from the events.
 *
 * Served only on a Jcode release from 1.0.0 to 1.11.8, read from the binary the seat launched, while
 * the session is attached on the current connection and the daemon on the bridge's socket is one this
 * launch started and runs a served release itself ({@link JcodeDaemon}).
 */
import { HarnessError, type JcodeClient, type ServerFrame } from "@1jehuang/jcode-sdk";
import { withLateReply } from "./steer-replies.js";
import { SessionSteerRefused, SessionSteerUnserved, type SessionSteerDispatcher, type SessionSteerSignal } from "@cotal-ai/connector-core";

/** The published Jcode releases read for this command: 1.0.0 to 1.11.8. */
export const SESSION_STEER_JCODE_RELEASES: ReadonlySet<string> = new Set([
  "1.0.0", "1.0.1", "1.0.2", "1.0.3", "1.1.0", "1.1.1", "1.1.2", "1.1.3", "1.1.4", "1.1.5", "1.1.6", "1.1.7",
  "1.1.8", "1.1.9", "1.2.0", "1.2.1", "1.2.2", "1.2.3", "1.2.4", "1.2.5", "1.3.0", "1.3.1", "1.3.2", "1.4.0",
  "1.5.0", "1.6.0", "1.6.1", "1.7.0", "1.8.0", "1.9.0", "1.10.0", "1.10.1", "1.11.0", "1.11.1", "1.11.2",
  "1.11.3", "1.11.4", "1.11.5", "1.11.6", "1.11.7", "1.11.8",
]);
/** The injection points where the daemon added the words to the running turn's history. */
const HISTORY_POINTS: ReadonlySet<string> = new Set(["B", "C", "D"]);

/** From 1.9.0 a queued user message can join after a tool call; below it, at the next request. */
export function jcodeSteerReach(release: string | undefined): "next-request" | "tool-boundary" | undefined {
  if (!release || !SESSION_STEER_JCODE_RELEASES.has(release)) return undefined;
  const [major, minor] = release.split(".").map(Number);
  return major! > 1 || minor! >= 9 ? "tool-boundary" : "next-request";
}

/** What a `soft_interrupt_injected` frame proves for the request `id` in `session`, if anything. */
export function injectedState(frame: ServerFrame, session: string, id: string): SessionSteerSignal["state"] | undefined {
  const f = frame as { ev?: unknown; session_id?: unknown; client_ids?: unknown; point?: unknown };
  if (f.ev !== "soft_interrupt_injected" || f.session_id !== session) return undefined;
  if (!Array.isArray(f.client_ids) || !f.client_ids.includes(id)) return undefined;
  if (f.point === "turn_start") return "turn-started";
  return typeof f.point === "string" && HISTORY_POINTS.has(f.point) ? "inserted" : undefined;
}

/** A refusal the bridge answers itself before it forwards anything: the request names a session
 *  this connection is not attached to. Every other error may come from the daemon. */
export function refusedByBridge(e: unknown): boolean {
  return e instanceof HarnessError && e.code === "unknown_session";
}

/** What a correlated reply to the request says: the bridge took it, refused it, or neither. Only a
 *  reply of kind `error` can refuse; any other reply that is not `ok` proves nothing. */
export function replyState(reply: unknown): "ok" | { refused: string } | { unknown: Error } {
  const r = reply as { ev?: unknown; code?: unknown; message?: unknown };
  if (r?.ev === "ok") return "ok";
  if (r?.ev === "error") {
    const e = new HarnessError(String(r.code ?? ""), String(r.message ?? ""));
    return refusedByBridge(e) ? { refused: e.message } : { unknown: e };
  }
  return { unknown: new Error(`the bridge answered soft_interrupt with ${JSON.stringify(r?.ev) ?? "no kind"}`) };
}

/** An SDK request timeout: the SDK stopped waiting, and the connection may still be open. */
const timedOut = (e: unknown): boolean => e instanceof HarnessError && e.code === "timeout";

/** How long any stop waits for session-steer requests already written. Every stop ends with the
 *  runtime's escalation after its 3 s grace, so it waits at most 1 s and keeps its ordered teardown. */
export const SESSION_STEER_STOP_MS = 1_000;

/** The seat state the dispatcher reads at each call: a bridge recovery replaces the client. */
export interface JcodeSessionSteerHost {
  client: JcodeClient | undefined;
  sessionId: string | undefined;
  reconnecting: boolean;
  stopping?: boolean;
  jcodeRelease?: string;
  /** A request on `client` was released with no reply, which may still arrive there. */
  replyLost?: (client: JcodeClient) => void;
}

/** The daemon on the bridge's socket. */
export interface JcodeDaemon {
  /** Why it does not serve `session-steer`, or undefined when it does. */
  reason(): string | undefined;
  /** The release its own executable reported, once the check passed. */
  release(): string | undefined;
}

export interface JcodeSessionSteer {
  readonly dispatcher: SessionSteerDispatcher;
  /** The launch's daemon, session or connection may have changed. */
  changed(): void;
  /** How many `soft_interrupt` requests the bridge has not answered yet. */
  inFlight(): number;
  /** Resolves true once the bridge answered every request, or false when `ms` passes first. */
  settled(ms: number): Promise<boolean>;
  /** Called each time a request is written or settles, so presence and queued work can follow. */
  onChange(f: () => void): void;
  /** Jcode reported the session idle: it ends the hold of a request the SDK stopped waiting for,
   *  now or when it does. */
  idle(): void;
}

/** `daemon` checks the daemon on the bridge's socket before every send. `lateReply` writes the
 *  request and hands its correlated reply after the SDK's own timeout to the caller. */
export function jcodeSessionSteer(host: JcodeSessionSteerHost, daemon: JcodeDaemon, lateReply: typeof withLateReply = withLateReply): JcodeSessionSteer {
  let notify = (): void => {};
  const requests = new InFlight();
  const unsupported = (): string | undefined => {
    const release = host.jcodeRelease;
    if (!release || !SESSION_STEER_JCODE_RELEASES.has(release))
      return `session-steer serves Jcode releases 1.0.0 to 1.11.8, and this seat runs ${release ?? "an unknown version"}`;
    if (!host.client || !host.sessionId || host.reconnecting) return "the Jcode session is not attached";
    return daemon.reason();
  };
  const dispatcher: SessionSteerDispatcher = {
    unsupported,
    refuseNow: () => (host.stopping ? "the Jcode seat is stopping" : undefined),
    reach: () => jcodeSteerReach(daemon.release()),
    as: () => "user",
    watch: (changed) => { notify = changed; },
    send: ({ id, text }, handedOver, signal) => new Promise<SessionSteerSignal>((resolve, reject) => {
      const cause = unsupported();
      const client = host.client;
      const session = host.sessionId;
      if (cause !== undefined || !client || !session) return reject(new SessionSteerUnserved(cause ?? "the Jcode session is not attached"));
      let done = false;
      let handed = false;
      // The late-reply observer lives while the lane waits or the request holds the seat: a late
      // `ok` hands over while the lane waits, and any correlated reply ends the hold. It goes once
      // both are over, or when the connection closes.
      let dispose = (): void => {};
      let release = (): void => {};
      let holding = false;
      // Once both the lane and the hold are over, nothing of this request stays on the connection.
      const retire = (): void => {
        if (!done || holding) return;
        dispose();
        client.off("close", onLost);
      };
      // A closed connection ends the hold, and with the lane over, the observer too.
      const onLost = (): void => release();
      const end = (): void => {
        done = true;
        client.off("event", onEvent);
        client.off("close", onClose);
        retire();
      };
      // Listen first, then write: the pickup can come before the reply.
      const onEvent = (frame: ServerFrame): void => {
        const state = injectedState(frame, session, id);
        if (state) { end(); resolve({ state }); }
      };
      // A closed connection carries no more events. After the bridge's ok the lane keeps the
      // hand-over; before it, nothing is known.
      const onClose = (): void => {
        if (done) return;
        end();
        if (!handed) reject(new Error("the Jcode connection closed before any answer"));
      };
      const answered = (reply: unknown): void => {
        if (done) return;
        const r = replyState(reply);
        if (r === "ok") { handed = true; return handedOver(); }
        end();
        reject("refused" in r ? new SessionSteerRefused(r.refused) : r.unknown);
      };
      // The request runs until the bridge answers it, whatever the lane does; it holds the seat busy.
      // An SDK timeout is not an answer: the request stays held until its correlated reply comes,
      // Jcode reports the session idle after the write, or the connection closes.
      client.on("event", onEvent);
      client.once("close", onClose);
      signal.addEventListener("abort", end, { once: true });
      let written: { request: Promise<unknown>; dispose: () => void };
      try {
        written = lateReply(client,
          () => client.request({ req: "soft_interrupt", session_id: session, content: text, urgent: false, client_id: id } as Parameters<JcodeClient["request"]>[0]),
          (reply) => { release(); answered(reply); });
      } catch (e) {
        // Nothing was written, so nothing is held.
        end();
        return reject(new SessionSteerUnserved((e as Error).message));
      }
      // Taken once the write is set up, so a write that never happened holds nothing.
      const settle = requests.add();
      holding = true;
      dispose = written.dispose;
      release = (): void => { settle(); holding = false; retire(); };
      client.once("close", onLost);
      written.request.then(
        (reply) => { release(); answered(reply); },
        (e: unknown) => {
          if (!timedOut(e)) {
            release();
            if (!done) { end(); reject(e); }
            return;
          }
          // An idle report ends the hold with no reply. That reply can still arrive on this client,
          // where the next run would read it as its own, so the connection is retired first.
          requests.unanswered(settle, () => { host.replyLost?.(client); release(); });
        },
      );
    }),
  };
  return {
    dispatcher,
    changed: () => notify(),
    inFlight: () => requests.count,
    settled: (ms) => requests.settled(ms),
    onChange: (f) => requests.onChange(f),
    idle: () => requests.idle(),
  };
}

/** Requests written and not answered yet. */
class InFlight {
  count = 0;
  private readonly waiters = new Set<() => void>();
  private listener = (): void => {};
  private readonly live = new Set<() => void>();
  private readonly idleSeen = new Set<() => void>();
  private readonly byIdle = new Map<() => void, () => void>();
  /** The SDK stopped waiting for this request. One that already saw an idle report ends through
   *  `onIdle` now; the others at the next idle report. */
  unanswered(settle: () => void, onIdle: () => void): void {
    if (this.idleSeen.has(settle)) return onIdle();
    this.byIdle.set(settle, onIdle);
  }
  /** Jcode reported the session idle. A request the SDK stopped waiting for ends; one it still
   *  waits for remembers the report, since its reply may still come. The report ends the hold only. */
  idle(): void {
    for (const settle of this.live) this.idleSeen.add(settle);
    const all = [...this.byIdle.values()];
    this.byIdle.clear();
    for (const onIdle of all) onIdle();
  }
  add(): () => void {
    this.count++;
    this.listener();
    let open = true;
    const settle = (): void => {
      if (!open) return;
      open = false;
      this.live.delete(settle);
      this.idleSeen.delete(settle);
      this.byIdle.delete(settle);
      this.count--;
      this.listener();
      if (this.count === 0) for (const w of [...this.waiters]) w();
    };
    this.live.add(settle);
    return settle;
  }
  onChange(f: () => void): void { this.listener = f; }
  settled(ms: number): Promise<boolean> {
    if (this.count === 0) return Promise.resolve(true);
    return new Promise((resolve) => {
      const done = (ok: boolean): void => { this.waiters.delete(onDone); clearTimeout(timer); resolve(ok); };
      const onDone = (): void => done(true);
      this.waiters.add(onDone);
      const timer = setTimeout(() => done(false), ms);
      timer.unref?.();
    });
  }
}
