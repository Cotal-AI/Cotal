import { nativeBindingAfter } from "@cotal-ai/core";
import type { NatsConnection } from "@nats-io/transport-node";
import { Cancelled, EffectError, RunReleased, type CancelSignal } from "@cotal-ai/lang";
import { delay } from "./delay.js";

export const TURN_RECONNECT_GRACE_MS = 30_000;

/** The attempt cannot settle an effect when its journal cannot be reached. */
export class TurnTransportRelease extends RunReleased {}

export class TurnConnectionClosed extends EffectError {
  constructor() { super("L4000", "handler-fault", "the turn's broker client closed permanently"); }
}

type TurnTransport = { reconnecting(): boolean; closed(): boolean; disconnects(): number };
const transports = new WeakMap<NatsConnection, TurnTransport>();

/** Track the status of a standing client, including a disconnect that ends during a read. */
export function watchTurnTransport(nc: NatsConnection): TurnTransport {
  const existing = transports.get(nc);
  if (existing !== undefined) return existing;
  // The status feed has no initial event. The pinned client's protocol exposes its current link.
  const client = nc as NatsConnection & { protocol?: { connected: boolean } };
  const state = { bound: client.protocol?.connected ?? !nc.isClosed(), disconnects: 0 };
  void (async () => {
    for await (const event of nc.status()) {
      const bound = nativeBindingAfter(event.type);
      if (bound === undefined) continue;
      if (!bound && state.bound) state.disconnects++;
      state.bound = bound;
    }
  })().catch(() => { state.bound = false; });
  const transport = {
    reconnecting: () => (!state.bound || client.protocol?.connected === false) && !nc.isClosed(),
    closed: () => nc.isClosed(),
    disconnects: () => state.disconnects,
  };
  transports.set(nc, transport);
  return transport;
}

export async function waitForTurnConnection(transport: TurnTransport, signal: CancelSignal, stopAt: number): Promise<void> {
  for (;;) {
    if (signal.cancelled && transport.reconnecting()) throw new TurnTransportRelease(signal.reason ?? "cancelled");
    if (signal.cancelled) throw new Cancelled(signal.reason ?? "cancelled");
    if (transport.closed()) throw new TurnConnectionClosed();
    if (!transport.reconnecting()) return;
    const remaining = stopAt - performance.now();
    if (remaining <= 0) throw new TurnTransportRelease("the broker did not reconnect within the turn's recovery window");
    await delay(Math.min(remaining, 250));
  }
}

/** Never submit a settling append on a known disconnected client. */
export async function waitForTurnJournal(reconnecting: () => boolean, stop: () => string | undefined): Promise<void> {
  const end = performance.now() + TURN_RECONNECT_GRACE_MS;
  while (reconnecting()) {
    const reason = stop();
    if (reason !== undefined) throw new TurnTransportRelease(reason);
    const remaining = end - performance.now();
    if (remaining <= 0) throw new TurnTransportRelease("the broker did not reconnect in time to record the turn");
    await delay(Math.min(remaining, 250));
  }
}
