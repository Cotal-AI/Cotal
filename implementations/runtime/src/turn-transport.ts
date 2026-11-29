import { nativeBindingAfter } from "@cotal-ai/core";
import type { NatsConnection } from "@nats-io/transport-node";
import { Cancelled, EffectError, type CancelSignal } from "@cotal-ai/lang";
import { delay } from "./delay.js";

export const TURN_RECONNECT_GRACE_MS = 30_000;

/** The host must decline to record a turn verdict at its settling append. */
export class TurnTransportInterrupted extends Error {
  constructor(message: string, readonly recover: boolean) { super(message); }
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
    if (signal.cancelled && transport.reconnecting()) throw new TurnTransportInterrupted(signal.reason ?? "cancelled", false);
    if (signal.cancelled) throw new Cancelled(signal.reason ?? "cancelled");
    if (transport.closed()) throw new TurnConnectionClosed();
    if (!transport.reconnecting()) return;
    const remaining = stopAt - performance.now();
    if (remaining <= 0) throw new TurnTransportInterrupted("the broker did not reconnect within the turn's recovery window", true);
    await delay(Math.min(remaining, 250));
  }
}

/** Never submit a settling append on a known disconnected client. */
export async function waitForTurnJournal(reconnecting: () => boolean, stop: () => string | undefined): Promise<void> {
  const end = performance.now() + TURN_RECONNECT_GRACE_MS;
  while (reconnecting()) {
    const reason = stop();
    if (reason !== undefined) throw new TurnTransportInterrupted(reason, false);
    const remaining = end - performance.now();
    if (remaining <= 0) throw new TurnTransportInterrupted("the broker did not reconnect in time to record the turn", true);
    await delay(Math.min(remaining, 250));
  }
}
