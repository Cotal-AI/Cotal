import { AsyncLocalStorage } from "node:async_hooks";
import { ClosedConnectionError, type NatsConnection, type Subscription } from "@nats-io/transport-node";
import type { ConnectionState } from "./endpoint-connection-state.js";
import { serviceReplyWaits } from "./endpoint-service-replies.js";

export const watchCleanupScope = new AsyncLocalStorage<NatsConnection>();

export function pendingEndpointReplies(conn: ConnectionState, nc: NatsConnection) {
  const named = new Map<string, Promise<void>>();
  for (const wait of conn.requestsAwaitingReply.get(nc)?.values() ?? []) named.set(wait.reply, wait.settled);
  return { named, service: serviceReplyWaits(nc) };
}

/** NATS does not expose a receive-only drain. Fence at its pinned protocol boundary so even
 * a captured JetStream handle or Msg.respond cannot publish on the old credential. Keep only
 * the subscriptions for requests already sent. If the surface is absent, close without a grace. */
export function fenceReplyTransport(nc: NatsConnection, pending: ReturnType<typeof pendingEndpointReplies>): { prune: () => void; settled: Promise<void>[] } | undefined {
  const protocol = (nc as unknown as { protocol?: {
    publish: NatsConnection["publish"];
    subscribe: (sub: Subscription) => Subscription;
    resub: (sub: Subscription, subject: string) => void;
    subscriptions?: { all: () => Subscription[]; getMux: () => Subscription | null };
  } }).protocol;
  const subscriptions = protocol?.subscriptions;
  if (!protocol || typeof subscriptions?.all !== "function" || typeof subscriptions.getMux !== "function") return undefined;
  const replies = new Map<Subscription, Promise<void>>();
  for (const sub of subscriptions.all()) {
    const settled = pending.service?.get(sub) ?? pending.named.get(sub.getSubject());
    if (settled) replies.set(sub, settled);
  }
  const publish = protocol.publish.bind(protocol), subscribe = protocol.subscribe.bind(protocol), request = nc.request.bind(nc);
  let cleaning = true;
  const cleanupRequest = (subject: string) => cleaning && watchCleanupScope.getStore() === nc && /^\$JS\.API\.CONSUMER\.(INFO|DELETE)\./.test(subject);
  protocol.publish = (subject, ...args) => {
    if (!cleanupRequest(subject)) throw new ClosedConnectionError();
    publish(subject, ...args);
  };
  protocol.subscribe = (sub) => {
    if (!cleaning || watchCleanupScope.getStore() !== nc) throw new ClosedConnectionError();
    return subscribe(sub);
  };
  protocol.resub = () => { throw new ClosedConnectionError(); };
  nc.request = (subject, ...args) => cleanupRequest(subject) ? request(subject, ...args) : Promise.reject(new ClosedConnectionError());
  nc.reconnect = () => Promise.reject(new ClosedConnectionError());
  const unsubscribeOthers = (mux?: Subscription | null) => {
    for (const sub of subscriptions.all()) {
      if (sub !== mux && !replies.has(sub)) sub.unsubscribe();
    }
  };
  unsubscribeOthers(subscriptions.getMux());
  const prune = () => {
    cleaning = false;
    unsubscribeOthers();
  };
  return { prune, settled: [...replies.values()] };
}
