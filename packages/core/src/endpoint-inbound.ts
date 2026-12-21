// Helpers CotalEndpoint and its delivery plane both use to read an incoming message: the channel a
// channel message authenticates to, and the Delivery handle of a JetStream copy. Internal: the package
// index does not re-export this module.
import type { CotalMessage, Delivery } from "./types.js";
import type { ConnectionState } from "./endpoint-connection-state.js";
import type { Consumer, JsMsg } from "@nats-io/jetstream";
import { millis, type NatsConnection } from "@nats-io/transport-node";

export function authenticatedChannelMessage<M extends CotalMessage>(msg: M, channel: string): CotalMessage & M {
  if ((msg as CotalMessage).channel === channel && msg.to === undefined && msg.toService === undefined) return msg;
  const { to: _to, toService: _toService, ...base } = msg;
  return { ...base, channel } as CotalMessage & M;
}

/** The ack wait the broker reports for a bound consumer: how long a copy it delivers stays with
 *  its reader without an ack. */
export async function ackWaitOf(consumer: Consumer): Promise<number> {
  const { config } = await consumer.info(true);
  if (config.ack_wait === undefined) throw new Error(`consumer ${config.durable_name} reports no ack wait`);
  return millis(config.ack_wait);
}

/** The consumer a copy was delivered from, as its bind read it. `created` tells one incarnation of a
 *  durable from another that was created again under the same name. */
export interface BoundConsumer { stream: string; durable: string; created: string }

const consumerKey = (stream: string, durable: string): string => `${stream}/${durable}`;

/** Read what the bind of `consumer` returned and record it for `nc`, the connection that bound it. A
 *  bind that finishes after the endpoint moved on to another connection records nothing. The record
 *  answers for an older connection's copies only once that bind completes (`conn.bound`). */
export async function recordBound(conn: ConnectionState, nc: NatsConnection | undefined, consumer: Consumer): Promise<BoundConsumer> {
  const { stream_name: stream, name: durable, created } = await consumer.info(true);
  if (nc && conn.nc === nc) conn.boundConsumers.set(consumerKey(stream, durable), { created, nc });
  return { stream, durable, created };
}

const ACK = new TextEncoder().encode("+ACK");
const NAK = new TextEncoder().encode("-NAK");
const WORKING = new TextEncoder().encode("+WPI");

/** Publish an answer for a copy on the endpoint's current connection. A copy still on the connection
 *  that delivered it is answered there while it is open, as JetStream's own handle does. A copy of an
 *  earlier connection is answered only once the current one finished its bind, and only when that bind
 *  found the same consumer, in the same incarnation, that delivered the copy. The creation time seen at
 *  the rebind tells a consumer created again before it from the same one. It does not tell one replaced
 *  after the rebind read it, or restored with the same creation time. Otherwise this throws and the
 *  copy stays unacknowledged, eligible for redelivery under the broker's policy.
 *
 *  What ties an old copy to this endpoint: the handle closes over this endpoint's own connection state,
 *  so no other endpoint can answer it, and the endpoint's owner, actor and lifecycle are fixed at
 *  construction. For a role queue the durable is shared by the role's holders, so the tie is that same
 *  endpoint, bound again on a connection admitted for the same owner and lifecycle: its own DM bind
 *  precedes the role bind and fails the rebuild when it is refused. */
function answer(conn: Readonly<ConnectionState>, m: JsMsg, from: BoundConsumer, deliveredOn: NatsConnection | undefined, payload: Uint8Array, confirmed?: () => void): void {
  const nc = conn.nc;
  if (m.info.stream !== from.stream || m.info.consumer !== from.durable)
    throw new Error(`cannot answer a copy of ${m.info.stream}/${m.info.consumer}: it was not delivered by ${from.stream}/${from.durable}`);
  if (!nc || nc.isClosed())
    throw new Error(`cannot answer a copy of ${from.stream}/${from.durable}: the endpoint has no open connection; the copy stays unacknowledged and is eligible for redelivery`);
  if (nc !== deliveredOn) {
    const now = conn.boundConsumers.get(consumerKey(from.stream, from.durable));
    if (conn.bound !== nc || now?.nc !== nc || now.created !== from.created)
      throw new Error(`cannot answer a copy of ${from.stream}/${from.durable}: the current connection has not finished binding the consumer that delivered it; the copy stays unacknowledged and is eligible for redelivery`);
  }
  const reply = (m as JsMsg & { reply?: unknown }).reply;
  if (typeof reply !== "string" || !reply.startsWith("$JS.ACK."))
    throw new Error(`cannot answer a copy of ${from.stream}/${from.durable}: it carries no acknowledgement subject`);
  if (!confirmed) return nc.publish(reply, payload);
  nc.request(reply, payload, { timeout: ACK_CONFIRM_MS }).then(confirmed, confirmed);
}

/** A copy that sets {@link DurableDelivery.onAckConfirmed} has its ack sent as a request, which the broker
 *  answers once it has counted the ack. A bare ack and a `CONSUMER.INFO` request are handled apart by the
 *  broker, so an info read straight after a bare ack can still count the copy as unacked. */
export type DurableDelivery = Delivery & { onAckConfirmed?: () => void };

const ACK_CONFIRM_MS = 5_000;

/** A JetStream copy's {@link Delivery}, carrying the broker's own redelivery state for it. Its answers
 *  go out through {@link answer}. Every answer but an in-progress signal is final, and a later one is
 *  ignored, as JetStream's own handle does. `deliveredOn` is the connection that delivered the copy.
 *
 *  After stop began, an answer that can still go out goes out, by the same checks as before: a copy on a
 *  connection that is still open is answered there. One that cannot is dropped without an error and the
 *  handle is settled, because nothing will ever be sent on it. That copy stays unacknowledged and is
 *  eligible for redelivery under the broker's policy, and the lost answer is not reported. While the
 *  endpoint is alive and cannot send, the answer throws, so the host learns the copy was not
 *  acknowledged. */
export function durableDelivery(m: JsMsg, ackWaitMs: number, conn: Readonly<ConnectionState>, from: BoundConsumer, deliveredOn: NatsConnection | undefined, stopped: () => boolean): DurableDelivery {
  let settled = false;
  let onSettle: (() => void) | undefined;
  const send = (payload: Uint8Array, final: boolean): void => {
    if (settled) return;
    try {
      answer(conn, m, from, deliveredOn, payload, payload === ACK ? delivery.onAckConfirmed : undefined);
    } catch (e) {
      if (!stopped()) throw e;
      settled = true;
      onSettle?.();
      return;
    }
    settled = final;
    if (final) onSettle?.();
  };
  const nak = () => send(NAK, true);
  conn.pendingDurableNaks.add(nak);
  onSettle = () => { conn.pendingDurableNaks.delete(nak); };
  const delivery: DurableDelivery = {
    ack: () => send(ACK, true),
    nak,
    durable: true,
    redelivery: { deliveryCount: m.info.deliveryCount, ackWaitMs, working: () => send(WORKING, false) },
  };
  return delivery;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
