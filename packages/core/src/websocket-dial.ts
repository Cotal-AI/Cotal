import { ConnectionError, TimeoutError, wsconnect, type WsConnectionOptions, type NatsConnection } from "@nats-io/nats-core";

/** How long a close waits for the peer to answer the websocket closing handshake. */
export const CLOSE_ANSWER_MS = 5_000;

type Handler = ((event: unknown) => void) | null;
interface CloseFields { wasClean: boolean; code: number; reason: string }

function duration(ms: number): string {
  if (ms < 1_000) return `${ms} ms`;
  if (ms < 120_000) return `${(ms / 1_000).toFixed(1)} s`;
  if (ms < 7_200_000) return `${Math.round(ms / 60_000)} min`;
  return `${(ms / 3_600_000).toFixed(1)} h`;
}

/** The reason an error event carries, when the runtime gives one. */
function givenReason(event: unknown): string {
  const ev = event as { message?: unknown; error?: { message?: unknown; cause?: { message?: unknown } } } | undefined;
  for (const text of [ev?.message, ev?.error?.message, ev?.error?.cause?.message])
    if (typeof text === "string" && text !== "") return text;
  return "";
}

/**
 * The socket every websocket dial hands nats-core, through its public `wsFactory` option. It wraps
 * the runtime's WebSocket for two things nats-core's websocket transport does not do.
 *
 * It names a failure. The transport builds its `ConnectionError` from the error event's `message`,
 * and Node's WebSocket leaves that empty for every cause (a refusal, a DNS failure, a connect
 * timeout, a non-101 answer), so a failed dial was reported as a bare "ConnectionError". The events
 * this socket passes on say which URL failed, whether the socket had opened, how long it had been
 * trying or open, and any reason the runtime or the server gave.
 *
 * It bounds a close. The transport closes the socket and then waits for its close event: when
 * nats-core's ping check finds the connection stale, on a requested reconnect, and on `close()`.
 * When the peer is gone without a reset, as after a sleep that outlasted the far end's and the
 * NAT's memory of the connection, nobody answers the closing handshake and the event never comes.
 * The library then neither reconnects nor finishes closing, and an endpoint stop waits on it for
 * good. After {@link CLOSE_ANSWER_MS} without that event this socket delivers an unclean close
 * itself. The runtime's socket is left to finish on its own; the operating system ends it when its
 * retransmissions give up.
 *
 * It carries only the members of a WebSocket that the transport uses.
 */
class DialedWebSocket {
  onopen: Handler = null;
  onmessage: Handler = null;
  onclose: Handler = null;
  errorMessage?: string;
  private readonly socket: WebSocket;
  /** The URL without credentials or query, for messages. */
  private readonly target: string;
  private readonly startedAt = Date.now();
  private openedAt?: number;
  /** Whether the server has sent anything. */
  private heard = false;
  private closeTimer?: ReturnType<typeof setTimeout>;
  private finished = false;
  private errorHandler: Handler = null;
  private pendingError?: { type: "error"; message: string; error: unknown };
  private pendingClose?: CloseFields;

  constructor(url: string) {
    this.socket = new WebSocket(url);
    const shown = new URL(url);
    this.target = `${shown.protocol}//${shown.host}${shown.pathname}`;
    this.socket.binaryType = "arraybuffer";
    this.socket.onopen = (event) => {
      this.openedAt = Date.now();
      this.onopen?.(event);
    };
    this.socket.onmessage = (event) => {
      this.heard = true;
      this.onmessage?.(event);
    };
    this.socket.onerror = (event) => {
      if (this.finished) return;
      const reason = givenReason(event) || "the runtime gave no reason";
      const message = this.openedAt === undefined
        ? `could not open a websocket to ${this.target}: it failed after ${duration(Date.now() - this.startedAt)}; ${reason}`
        : `the websocket to ${this.target} failed after ${duration(Date.now() - this.openedAt)} open; ${reason}`;
      this.errorMessage = message;
      const failure = { type: "error" as const, message, error: (event as { error?: unknown }).error };
      if (this.errorHandler) this.errorHandler(failure);
      else this.pendingError = failure;
    };
    this.socket.onclose = (event) => {
      const { wasClean, code, reason } = event as unknown as CloseFields;
      if (wasClean) {
        this.finish({ wasClean, code, reason });
        return;
      }
      // The transport turns an unclean close into an error only when it has a reason, and with no
      // error it first waits for the send buffer to drain on a socket that has already closed.
      const when = this.openedAt === undefined ? "before it opened" : `after ${duration(Date.now() - this.openedAt)} open`;
      const message = `the websocket to ${this.target} closed with code ${code} ${when}${reason === "" ? "" : `: ${reason}`}`;
      this.errorMessage ??= message;
      this.finish({ wasClean, code, reason: message });
    };
  }

  set onerror(handler: Handler) {
    this.errorHandler = handler;
    if (!handler) return;
    // Node can reject a URL before nats-core resumes from awaiting its socket factory.
    // At this point nats-core has installed both handlers; the error can clear the close handler.
    const error = this.pendingError;
    const close = this.pendingClose;
    this.pendingError = undefined;
    this.pendingClose = undefined;
    if (error) handler(error);
    if (close) this.onclose?.({ type: "close", ...close });
  }

  get opened(): boolean {
    return this.openedAt !== undefined;
  }

  /** How far a dial got that ran out of time. */
  get unanswered(): string {
    const waited = duration(Date.now() - this.startedAt);
    if (this.heard) return `${this.target} did not finish the sign-in within ${waited}`;
    return `${this.target} gave no answer within ${waited}: the websocket ${this.openedAt === undefined ? "did not open" : "opened, but nothing came"}`;
  }

  get url(): string {
    return this.socket.url;
  }

  get binaryType(): WebSocket["binaryType"] {
    return this.socket.binaryType;
  }

  set binaryType(type: WebSocket["binaryType"]) {
    this.socket.binaryType = type;
  }

  get bufferedAmount(): number {
    return this.socket.bufferedAmount;
  }

  send(data: ArrayBufferLike | ArrayBufferView): void {
    this.socket.send(data as ArrayBuffer);
  }

  close(): void {
    this.socket.close();
    if (this.finished || this.closeTimer !== undefined) return;
    if (this.openedAt === undefined) {
      // An opening socket has no WebSocket closing handshake to wait for.
      this.finish({ wasClean: false, code: 1006, reason: `the websocket to ${this.target} was closed before it opened` });
      return;
    }
    this.closeTimer = setTimeout(() => this.finish({
      wasClean: false,
      code: 1006,
      reason: `the websocket to ${this.target} did not answer its closing handshake within ${duration(CLOSE_ANSWER_MS)}`,
    }), CLOSE_ANSWER_MS);
  }

  /** Deliver one close to the transport: the runtime's, or the one {@link close} supplies when the
   *  runtime's does not come. A later one is dropped. */
  private finish(event: CloseFields): void {
    if (this.finished) return;
    this.finished = true;
    clearTimeout(this.closeTimer);
    this.closeTimer = undefined;
    if (this.onclose) this.onclose({ type: "close", ...event });
    else if (!this.errorHandler && this.openedAt === undefined) this.pendingClose = event;
  }
}

export async function connectWebSocket(options: WsConnectionOptions): Promise<NatsConnection> {
  let socket: DialedWebSocket | undefined;
  // The native handshake can see the transport close before it sees the socket error.
  // Recover the diagnostic from the latest attempt; other errors keep their native type and cause.
  // Only a socket that opened keeps the native error as its cause, which unansweredDial reads.
  const describe = <T>(error: T): T | ConnectionError => {
    if (error instanceof ConnectionError && error.message === "connection closed" && socket?.errorMessage)
      return new ConnectionError(socket.errorMessage, socket.opened ? { cause: error } : undefined);
    return error;
  };
  const nc = await wsconnect({
    ...options,
    wsFactory: async (url) => {
      socket = undefined;
      socket = new DialedWebSocket(url);
      return { socket: socket as unknown as WebSocket };
    },
  }).catch((error: unknown) => {
    // nats-core ends a dial at its time limit with the bare word "timeout". The type stays, which unansweredDial reads.
    if (error instanceof TimeoutError && socket) error.message = socket.unanswered;
    throw describe(error);
  });
  const closed = nc.closed().then(describe);
  nc.closed = () => closed;
  return nc;
}
