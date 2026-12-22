import { AsyncLocalStorage } from "node:async_hooks";
import { AuthorizationError, UserAuthenticationExpiredError, type NatsConnection } from "@nats-io/transport-node";

const reconnects = new WeakMap<NatsConnection, Promise<void>>();
const proofRequestScope = new AsyncLocalStorage<object>();

/** Requests stayed in flight for the whole wait, so the transport and its old credential were kept. */
export class ReconnectBusyError extends Error {
  /** How many requests were in flight when the wait ended. */
  readonly pending: number;
  constructor(pending: number) {
    super(`credential reconnect: ${pending} outgoing request${pending === 1 ? "" : "s"} remained busy for 5000ms; connection retained, refresh must be retried`);
    this.pending = pending;
  }
}

interface ReconnectOptions {
  /** Stop admitting requests to the old transport while it drains existing requests. */
  drain?: boolean;
  /** Absolute bound for drain and reconnect together. */
  deadline?: number;
  /** Fail this refresh as soon as the broker rejects the new credential. */
  failOnAuthError?: boolean;
  /** Called immediately before native reconnect, after new requests are gated. */
  beforeReconnect?: () => void | Promise<void>;
  /** Check the new bind before releasing waiting requests. Only the proof may send during this check. */
  afterReconnect?: (signal: AbortSignal) => Promise<void>;
}

/** Refresh the same transport after at most five seconds waiting for outgoing requests.
 * A busy connection is retained. During native reconnect, new requests wait before their first
 * send, within their original timeout budget. No request is replayed. Named-reply users must
 * supply their pending count because those requests are outside the native multiplexer. */
export function requestSafeReconnect(nc: NatsConnection, additionalPending: () => number = () => 0, options: ReconnectOptions = {}): Promise<void> {
  const active = reconnects.get(nc);
  if (active) return active;
  const refresh = reconnectOnce(nc, additionalPending, options).finally(() => { reconnects.delete(nc); });
  reconnects.set(nc, refresh);
  return refresh;
}

async function reconnectOnce(nc: NatsConnection, additionalPending: () => number, options: ReconnectOptions): Promise<void> {
  const deadline = options.drain && options.deadline !== undefined ? options.deadline : Math.min(Date.now() + 5_000, options.deadline ?? Infinity);
  const proofToken = {};
  const proofAbort = new AbortController();
  const original = nc.request;
  let stopWatching: (() => void) | undefined;
  let ready!: () => void;
  let failed!: (error: Error) => void;
  const gate = new Promise<void>((resolve, reject) => { ready = resolve; failed = reject; });
  void gate.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  const gated: NatsConnection["request"] = async (subject, data, opts) => {
    if (proofRequestScope.getStore() === proofToken) return original.call(nc, subject, data, opts);
    const start = Date.now();
    const budget = opts?.timeout || 1_000;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([gate, new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => reject(new Error("credential reconnect: request deadline elapsed before initial send")), budget);
      })]);
      const remaining = budget - (Date.now() - start);
      if (remaining <= 0) throw new Error("credential reconnect: request deadline elapsed before initial send");
      return await original.call(nc, subject, data, { ...opts, timeout: remaining });
    } finally { clearTimeout(timeout); }
  };
  try {
    if (options.drain) nc.request = gated;
    for (;;) {
      if (nc.isClosed()) throw new Error("credential reconnect: connection already closed");
      const mux = (nc as unknown as { protocol?: { muxSubscriptions?: { size?: () => number } } }).protocol?.muxSubscriptions;
      if (typeof mux?.size !== "function")
        throw new Error("credential reconnect: native request multiplexer unavailable; connection retained");
      const pending = mux.size() + additionalPending();
      if (pending === 0) break;
      if (options.deadline !== undefined && Date.now() >= options.deadline)
        throw new Error("credential reconnect: credential refresh deadline elapsed");
      if (Date.now() >= deadline) throw new ReconnectBusyError(pending);
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }
    // Native reconnect returns before disconnect/prepare. Gate requests in the same turn as
    // the quiet observation so the reconnect cannot discard a newly submitted request.
    nc.request = gated;
    const statusStream = nc.status() as ReturnType<NatsConnection["status"]> & { stop?: () => void };
    const events = statusStream[Symbol.asyncIterator]();
    stopWatching = () => {
      // The native queued iterator's stop wakes a pending next(). Returning from the generator
      // alone would wait for a status event, which may never arrive if preparation refused.
      statusStream.stop?.();
      void events.return?.().catch(() => {});
    };
    const watch = async () => {
      for (;;) {
        const next = await events.next();
        if (next.done) break;
        const status = next.value;
        if (status.type === "reconnect") {
          if (options.afterReconnect) await proofRequestScope.run(proofToken, () => options.afterReconnect!(proofAbort.signal));
          return ready();
        }
        if (options.failOnAuthError && status.type === "error" &&
            (status.error instanceof AuthorizationError || status.error instanceof UserAuthenticationExpiredError)) return failed(status.error);
      }
      failed(new Error("credential reconnect: connection closed before native readiness"));
    };
    void watch().catch((error: unknown) => failed(error instanceof Error ? error : new Error(String(error))));
    const remaining = Math.min(5_000, (options.deadline ?? Infinity) - Date.now());
    if (remaining <= 0) throw new Error("credential reconnect: credential refresh deadline elapsed");
    timer = setTimeout(() => {
      proofAbort.abort();
      failed(new Error("credential reconnect: native readiness exceeded 5000ms; new requests were not sent"));
    }, remaining);
    const preparation = options.beforeReconnect?.();
    if (preparation) await Promise.race([preparation, gate]);
    await nc.reconnect();
    await gate;
  } catch (error) {
    if (error instanceof ReconnectBusyError) ready();
    else failed(error instanceof Error ? error : new Error(String(error)));
    throw error;
  } finally {
    clearTimeout(timer);
    proofAbort.abort();
    if (nc.request === gated) nc.request = original;
    stopWatching?.();
  }
}
