import type { NatsConnection, Subscription } from "@nats-io/transport-node";
import { requestSafeReconnect } from "./request-safe-reconnect.js";

type QueuedSubscription = Subscription & { queue?: string };
type ServingProtocol = {
  subscriptions: { all(): QueuedSubscription[] };
  unsub(sub: QueuedSubscription): void;
  _sub(sub: QueuedSubscription): void;
};

function servingProtocol(nc: NatsConnection): ServingProtocol {
  // The public unsubscribe/drain APIs also remove the local subscription, leaving nothing for
  // native reconnect to restore. Keep the local handle and withdraw only its broker interest.
  const { protocol } = nc as unknown as { protocol?: ServingProtocol };
  if (!protocol?.subscriptions?.all || !protocol.unsub || !protocol._sub)
    throw new Error("credential renewal: cannot transfer native subscription interest");
  return protocol;
}

export async function reconnectWithServingOverlap(
  resident: NatsConnection, overlap: NatsConnection, additionalPending: () => number,
): Promise<void> {
  const protocol = servingProtocol(resident);
  const covered = new Set(servingProtocol(overlap).subscriptions.all().filter((sub) => sub.queue && !sub.isClosed())
    .map((sub) => `${sub.queue} ${sub.getSubject()}`));
  const parked: QueuedSubscription[] = [];
  const oldClient = resident.info?.client_id;
  try {
    await requestSafeReconnect(resident, additionalPending, {
      beforeReconnect: async () => {
        if (overlap.isClosed()) throw new Error("credential renewal: serving overlap closed before handoff");
        for (const sub of protocol.subscriptions.all()) {
          if (!sub.queue || sub.isClosed() || sub.isDraining() || sub.getMax() !== undefined ||
              !covered.has(`${sub.queue} ${sub.getSubject()}`)) continue;
          parked.push(sub);
          protocol.unsub(sub);
        }
        if (parked.length === 0) return;
        // The first PONG confirms the broker stopped choosing this socket. The second flush
        // sends replies queued by callbacks that ran while the unsubscribe was on the wire.
        await resident.flush();
        await resident.flush();
      },
      afterReconnect: () => resident.flush(),
    });
  } catch (error) {
    if (!resident.isClosed() && oldClient !== undefined && resident.info?.client_id === oldClient) {
      for (const sub of parked) if (!sub.isClosed() && !sub.isDraining()) protocol._sub(sub);
    }
    throw error;
  }
}
