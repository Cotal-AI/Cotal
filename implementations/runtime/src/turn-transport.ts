import { nativeBindingAfter } from "@cotal-ai/core";
import type { NatsConnection } from "@nats-io/transport-node";
import { delay } from "./delay.js";

type TurnTransport = { reconnecting(): boolean; disconnects(): number };
const transports = new WeakMap<NatsConnection, TurnTransport>();

/** Track the status of a standing client, including a disconnect that ends during a read. */
export function watchTurnTransport(nc: NatsConnection): TurnTransport {
  const existing = transports.get(nc);
  if (existing !== undefined) return existing;
  const state = { bound: true, disconnects: 0 };
  void (async () => {
    for await (const event of nc.status()) {
      const bound = nativeBindingAfter(event.type);
      if (bound === undefined) continue;
      if (!bound && state.bound) state.disconnects++;
      state.bound = bound;
    }
  })().catch(() => { state.bound = false; });
  const transport = {
    reconnecting: () => !state.bound && !nc.isClosed(),
    disconnects: () => state.disconnects,
  };
  transports.set(nc, transport);
  return transport;
}

/** The turn outcome is decided at its deadline; only its durable append waits for transport. */
export async function waitForTurnJournal(reconnecting: () => boolean): Promise<void> {
  while (reconnecting()) await delay(250);
}
