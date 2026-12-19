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
 * the daemon behind the bridge is one this launch started ({@link ownDaemon}) and the session is
 * attached on the current connection.
 */
import { HarnessError, type JcodeClient, type ServerFrame } from "@1jehuang/jcode-sdk";
import { SessionSteerRefused, type SessionSteerDispatcher, type SessionSteerSignal } from "@cotal-ai/connector-core";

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

/** The seat state the dispatcher reads at each call: a bridge recovery replaces the client. */
export interface JcodeSessionSteerHost {
  client: JcodeClient | undefined;
  sessionId: string | undefined;
  reconnecting: boolean;
  jcodeRelease?: string;
}

export interface JcodeSessionSteer {
  readonly dispatcher: SessionSteerDispatcher;
  /** The launch's daemon, session or connection may have changed. */
  changed(): void;
}

/** `ownDaemon` says whether the daemon behind the current bridge is the one this launch started. */
export function jcodeSessionSteer(host: JcodeSessionSteerHost, ownDaemon: () => string | undefined): JcodeSessionSteer {
  let notify = (): void => {};
  const unsupported = (): string | undefined => {
    const release = host.jcodeRelease;
    if (!release || !SESSION_STEER_JCODE_RELEASES.has(release))
      return `session-steer serves Jcode releases 1.0.0 to 1.11.8, and this seat runs ${release ?? "an unknown version"}`;
    if (!host.client || !host.sessionId || host.reconnecting) return "the Jcode session is not attached";
    return ownDaemon();
  };
  const dispatcher: SessionSteerDispatcher = {
    unsupported,
    reach: () => jcodeSteerReach(host.jcodeRelease),
    watch: (changed) => { notify = changed; },
    send: ({ id, text }, handedOver, signal) => new Promise<SessionSteerSignal>((resolve, reject) => {
      const cause = unsupported();
      const client = host.client;
      const session = host.sessionId;
      if (cause !== undefined || !client || !session) return reject(new SessionSteerRefused(cause ?? "the Jcode session is not attached"));
      let done = false;
      const end = (): void => { done = true; client.off("event", onEvent); };
      // Listen first, then write: the pickup can come before the reply.
      const onEvent = (frame: ServerFrame): void => {
        const state = injectedState(frame, session, id);
        if (state) { end(); resolve({ state }); }
      };
      client.on("event", onEvent);
      signal.addEventListener("abort", end, { once: true });
      client.request({ req: "soft_interrupt", session_id: session, content: text, urgent: false, client_id: id } as Parameters<JcodeClient["request"]>[0]).then(
        (reply) => {
          if (done) return;
          if ((reply as { ev?: unknown }).ev === "ok") return handedOver();
          const code = String((reply as { code?: unknown }).code ?? "");
          end();
          const e = new HarnessError(code, String((reply as { message?: unknown }).message ?? ""));
          reject(refusedByBridge(e) ? new SessionSteerRefused(e.message) : e);
        },
        (e: unknown) => { if (!done) { end(); reject(e); } },
      );
    }),
  };
  return { dispatcher, changed: () => notify() };
}
