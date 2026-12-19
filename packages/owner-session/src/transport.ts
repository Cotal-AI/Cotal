/**
 * The interface a host implements to give {@link openSession} one seat: calls to the seat's `agent`
 * endpoint (SPEC 13.22), the seat's presence, and its frames, live and retained. The reader does no
 * I/O of its own, so the same session runs in a browser over a backend route and in a terminal
 * over a NATS connection.
 */
import type { PresenceAgentEndpoint, PresencePrompts, PresenceSent } from "@cotal-ai/core/agent-contract";
import type { SeatId, SessionFrame } from "./frames.js";

/** The process a call reaches: the seat's lifecycle and the `runtime.id` its presence publishes. */
export interface ProcessPin {
  readonly uid: string;
  readonly runtimeId: string;
}

/** What a seat's presence says, as far as the reader uses it. `status` is the presence status;
 *  `runtime`, `prompts` and `agentEndpoint` are absent while the seat serves no `agent` endpoint. */
export interface SeatPresence {
  readonly status: string;
  readonly lifecycleUid?: string;
  readonly runtime?: { readonly id: string };
  readonly prompts?: PresencePrompts;
  readonly agentEndpoint?: PresenceAgentEndpoint;
  /** The seat's read-back store: how many items wait, and its `seq`. */
  readonly sent?: PresenceSent;
  /** The seat's settings counter (presence `options`, SPEC 6): it moves on every change `options`
   *  would show, and means something only with `runtime.id`. */
  readonly options?: { readonly seq: number };
  /** The seat's native controls counter (presence `nativeControls`, SPEC 6): it moves on every
   *  native change the connector detects and every change of an action's state, and means something
   *  only with `runtime.id`. */
  readonly nativeControls?: { readonly seq: number };
}

/** One call's answer: the command's output and the process that took the call. The host validates
 *  `data` against the command's closed output schema before it resolves, and drops a value that does
 *  not match (SPEC 13.22 reader rules). */
export interface CallAnswer {
  readonly data: unknown;
  readonly process: ProcessPin;
  readonly generation?: number;
}

/** How far a refused call got: `not-executed` did not run, `executed` ran and its reply failed, and
 *  `unknown` may have run (SPEC 13.3). */
export type CallOutcome = "not-executed" | "executed" | "unknown";

/** A call the seat or the route refused, with the process it was addressed to, so the read that
 *  follows an unknown effect goes to the same process. */
export class CallRefused extends Error {
  override readonly name = "CallRefused";
  constructor(
    message: string,
    readonly code: string,
    readonly outcome: CallOutcome,
    readonly process?: ProcessPin,
    readonly details?: readonly { readonly kind: string; readonly [key: string]: unknown }[],
    readonly generation?: number,
  ) {
    super(message);
  }
}

/** One rail's retained read: its frames, oldest first, or the reason it could not be read. A host
 *  returns each rail on its own, so a failed payload read never takes the event transcript with it. */
export type RailRead = { readonly frames: readonly SessionFrame[] } | { readonly error: string };

export interface SessionTransport {
  /** The one seat this transport serves. The session keeps only this seat's frames, whatever
   *  {@link frames} and {@link history} hand it. */
  readonly seat: SeatId;
  /** Call one `agent` endpoint command as the seat's owner. With `pin`, only that process may take
   *  it. Rejects with {@link CallRefused}. For `describe`, omit the empty argument object when
   *  constructing the wire request. `deadlineMs`, when given, is the request time to give the agent;
   *  a host that cannot set it gives its own, which must be at least 12 s for `session-steer`. */
  call(command: string, args: Record<string, unknown>, pin?: ProcessPin, deadlineMs?: number): Promise<CallAnswer>;
  /** The seat's presence now, undefined while it is offline or absent. */
  presence(): SeatPresence | undefined;
  /** Call `onChange` on every presence change of the seat. Returns a function that stops. */
  watchPresence(onChange: () => void): () => void;
  /** Call `onReconnect` each time the host's connection comes back after it was lost, so the session
   *  reads again what it may have missed (SPEC 13.22). A host that never reconnects leaves it out.
   *  Returns a function that stops. */
  watchReconnect?(onReconnect: () => void): () => void;
  /** The current credential generation, starting at zero and rising on each replacement. */
  credentialGeneration?(): number;
  /** Notify the session after replacing the credential, with its new generation. */
  watchCredential?(onChange: (generation: number) => void): () => void;
  /** Follow the seat's live frames on both rails. Returns a function that stops. A frame of another
   *  seat is refused and counted in `SessionState.framesRefused`. */
  frames(onFrame: (frame: SessionFrame) => void): () => void;
  /** The frames the space retains for the seat, each rail on its own. */
  history(): Promise<{ readonly events: RailRead; readonly payloads: RailRead }>;
}
