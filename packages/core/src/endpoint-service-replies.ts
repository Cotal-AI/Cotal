import type { NatsConnection, Subscription } from "@nats-io/transport-node";

const pendingReplies = new WeakMap<NatsConnection, Map<Subscription, Promise<void>>>();
let issuing: NatsConnection | undefined;

/** The exchange subscribes and publishes synchronously; only its waiter survives this scope. */
export function withServiceReplyTracking<T>(nc: NatsConnection, call: () => T): T {
  const previous = issuing;
  issuing = nc;
  try { return call(); }
  finally { issuing = previous; }
}

export function tracksServiceReplies(nc: NatsConnection): boolean {
  return issuing === nc;
}

export function trackServiceReply(nc: NatsConnection, sub: Subscription): (() => void) | undefined {
  if (!tracksServiceReplies(nc)) return;
  let pending = pendingReplies.get(nc);
  if (!pending) pendingReplies.set(nc, pending = new Map());
  let settle!: () => void;
  pending.set(sub, new Promise<void>((resolve) => { settle = resolve; }));
  return () => { pending.delete(sub); settle(); };
}

export function serviceReplyWaits(nc: NatsConnection): ReadonlyMap<Subscription, Promise<void>> | undefined {
  return pendingReplies.get(nc);
}
