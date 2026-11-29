import { EpEnvelopeError, nativeBindingAfter, unansweredRequest } from "@cotal-ai/core";
import { ConnectionError, RequestError, TimeoutError, type NatsConnection } from "@nats-io/transport-node";
import { Cancelled, EffectError, type CancelSignal } from "@cotal-ai/lang";
import { setTimeout as sleep } from "node:timers/promises";
import { delay } from "./delay.js";

export const TURN_RECONNECT_GRACE_MS = 30_000;

/** The host must decline to record a turn verdict at its settling append. */
export class TurnTransportInterrupted extends Error {
  constructor(message: string, readonly recover: boolean) {
    super(message);
    this.name = "TurnTransportInterrupted";
  }
}

export class TurnConnectionClosed extends EffectError {
  constructor() { super("L4000", "handler-fault", "the turn's broker client closed permanently"); }
}

type TurnTransport = { reconnecting(): boolean; closed(): boolean; disconnects(): number };
const transports = new WeakMap<NatsConnection, TurnTransport>();

/** Track the status of a standing client, including a disconnect that ends during a read. */
export function watchTurnTransport(nc: NatsConnection): TurnTransport {
  const existing = transports.get(nc);
  if (existing !== undefined) return existing;
  // The status feed has no initial event. Treat silence as unknown until the broker answers.
  const state = { bound: false, disconnects: 0 };
  void (async () => {
    while (!nc.isClosed()) {
      try {
        const events = nc.status();
        const generation = state.disconnects;
        void nc.rtt().then(() => {
          if (state.disconnects === generation && !nc.isClosed()) state.bound = true;
        }, () => {});
        for await (const event of events) {
          const bound = event.type === "reconnecting" ? false : nativeBindingAfter(event.type);
          if (bound === undefined) continue;
          if (!bound) state.disconnects++;
          state.bound = bound;
        }
      } catch { /* Resubscribe while the connection is open. */ }
      state.bound = false;
      state.disconnects++;
      if (!nc.isClosed()) await delay(250);
    }
  })();
  const transport = {
    reconnecting: () => !state.bound && !nc.isClosed(),
    closed: () => nc.isClosed(),
    disconnects: () => state.disconnects,
  };
  transports.set(nc, transport);
  return transport;
}

export async function waitForTurnConnection(transport: TurnTransport, signal: CancelSignal, stopAt: number): Promise<void> {
  for (;;) {
    if (signal.cancelled) throw new Cancelled(signal.reason ?? "cancelled");
    if (transport.closed()) throw new TurnConnectionClosed();
    if (!transport.reconnecting()) return;
    const remaining = stopAt - performance.now();
    if (remaining <= 0) throw new TurnTransportInterrupted("the broker did not reconnect within the turn's recovery window", true);
    await delay(Math.min(remaining, 250));
  }
}

/** Never submit a settling append on a known disconnected client. */
export async function waitForTurnJournal(
  reconnecting: () => boolean,
  stop: () => string | undefined,
  withdraw?: (signal: AbortSignal) => Promise<void>,
): Promise<void> {
  const end = performance.now() + TURN_RECONNECT_GRACE_MS;
  if (withdraw !== undefined) return await withdrawWithinBound(reconnecting, stop, end, withdraw);
  while (reconnecting()) {
    const reason = stop();
    if (reason !== undefined) throw new TurnTransportInterrupted(reason, false);
    const remaining = end - performance.now();
    if (remaining <= 0) throw new TurnTransportInterrupted("the broker did not reconnect in time to record the turn", true);
    await delay(Math.min(remaining, 250));
  }
}

async function withdrawWithinBound(
  reconnecting: () => boolean,
  stop: () => string | undefined,
  end: number,
  withdraw: (signal: AbortSignal) => Promise<void>,
): Promise<void> {
  const abort = new AbortController();
  const check = () => {
    const reason = stop();
    if (reason !== undefined) throw new TurnTransportInterrupted(reason, false);
    if (performance.now() >= end) {
      const message = reconnecting() ? "the broker did not reconnect in time to record the turn"
        : "the Manager did not acknowledge withdrawal of the cancelled turn within the recovery window";
      throw new TurnTransportInterrupted(message, true);
    }
  };
  try {
    await Promise.race([
      (async () => {
        let confirmed = false;
        for (;;) {
          check();
          if (!reconnecting()) {
            if (!confirmed) {
              try { await withdraw(abort.signal); confirmed = true; }
              catch (error) {
                abort.signal.throwIfAborted();
                if (!withdrawalUnanswered(error)) throw error;
              }
            }
            check();
            if (confirmed && !reconnecting()) return;
          }
          await sleep(250, undefined, { signal: abort.signal, ref: false });
        }
      })(),
      (async () => {
        for (;;) {
          check();
          await sleep(Math.min(250, Math.max(1, end - performance.now())), undefined, { signal: abort.signal, ref: false });
        }
      })(),
    ]);
  } finally { abort.abort(); }
}

function withdrawalUnanswered(error: unknown): boolean {
  const request = error instanceof RequestError ? error : error instanceof Error ? error.cause : undefined;
  return error instanceof ConnectionError || error instanceof TimeoutError || unansweredRequest(error)
    || (request instanceof RequestError && request.isNoResponders())
    || (error instanceof EpEnvelopeError && (error.code === "unavailable" || error.code === "deadline-exceeded"));
}
