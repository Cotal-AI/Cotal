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
export async function recordBound(conn: ConnectionState, nc: NatsConnection | undefined, consumer: Consumer, current: () => boolean = () => true): Promise<BoundConsumer> {
  const { stream_name: stream, name: durable, created } = await consumer.info(true);
  if (nc && conn.nc === nc && current()) conn.boundConsumers.set(consumerKey(stream, durable), { created, nc });
  return { stream, durable, created };
}

const ACK = new TextEncoder().encode("+ACK");
const NAK = new TextEncoder().encode("-NAK");
const WORKING = new TextEncoder().encode("+WPI");

/** Everything answering one JetStream copy needs, read off the copy when it arrives: its
 *  acknowledgement subject and the coordinates {@link answer} checks before publishing on it. The
 *  endpoint holds this instead of the `JsMsg`, whose `data` is the delivered payload, so a copy the
 *  host leaves unsettled costs the endpoint a subject and not its bytes. `reply` is `unknown`
 *  because `JsMsg` does not declare it. */
interface DurableCopy { stream: string; consumer: string; seq: number; deliveryCount: number; reply: unknown }

/** The key an unsettled copy is held under: the consumer that delivered it, and the stream sequence
 *  of the message. nats-server tracks its own outstanding deliveries the same way, one `o.pending`
 *  entry per stream sequence whose timestamp a redelivery updates in place, so one message on one
 *  consumer is one entry here however many times the broker redelivers it. */
const copyKey = (from: BoundConsumer, seq: number): string => `${consumerKey(from.stream, from.durable)}/${seq}`;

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
function answer(conn: Readonly<ConnectionState>, copy: DurableCopy, from: BoundConsumer, deliveredOn: NatsConnection | undefined, payload: Uint8Array): void {
  const nc = conn.nc;
  if (copy.stream !== from.stream || copy.consumer !== from.durable)
    throw new Error(`cannot answer a copy of ${copy.stream}/${copy.consumer}: it was not delivered by ${from.stream}/${from.durable}`);
  if (!nc || nc.isClosed())
    throw new Error(`cannot answer a copy of ${from.stream}/${from.durable}: the endpoint has no open connection; the copy stays unacknowledged and is eligible for redelivery`);
  if (nc !== deliveredOn) {
    const now = conn.boundConsumers.get(consumerKey(from.stream, from.durable));
    if (conn.bound !== nc || now?.nc !== nc || now.created !== from.created)
      throw new Error(`cannot answer a copy of ${from.stream}/${from.durable}: the current connection has not finished binding the consumer that delivered it; the copy stays unacknowledged and is eligible for redelivery`);
  }
  const reply = copy.reply;
  if (typeof reply !== "string" || !reply.startsWith("$JS.ACK."))
    throw new Error(`cannot answer a copy of ${from.stream}/${from.durable}: it carries no acknowledgement subject`);
  nc.publish(reply, payload);
}

/** A JetStream copy's {@link Delivery}, carrying the broker's own redelivery state for it. Its answers
 *  go out through {@link answer}. Every answer but an in-progress signal is final, and a later one is
 *  ignored, as JetStream's own handle does. `deliveredOn` is the connection that delivered the copy.
 *
 *  After stop began, an answer that can still go out goes out, by the same checks as before: a copy on a
 *  connection that is still open is answered there. One that cannot is dropped without an error and the
 *  handle is settled, because nothing will ever be sent on it. That copy stays unacknowledged and is
 *  eligible for redelivery under the broker's policy, and the lost answer is not reported. While the
 *  endpoint is alive and cannot send, the answer throws, so the host learns the copy was not
 *  acknowledged.
 *
 *  The handle this returns is the host's, and holds the copy for as long as the host does. What the
 *  endpoint itself keeps is the entry in {@link ConnectionState.pendingDurableNaks}, which answers
 *  this copy at a handoff stop. Reading the copy here and building the handle in
 *  {@link copyDelivery} keeps `m` out of the scope every registered closure is created in, so the
 *  entry holds an acknowledgement subject and not the delivered bytes. */
export function durableDelivery(m: JsMsg, ackWaitMs: number, conn: Readonly<ConnectionState>, from: BoundConsumer, deliveredOn: NatsConnection | undefined, stopped: () => boolean): Delivery {
  return copyDelivery(
    { stream: m.info.stream, consumer: m.info.consumer, seq: m.seq, deliveryCount: m.info.deliveryCount, reply: (m as JsMsg & { reply?: unknown }).reply },
    ackWaitMs, conn, from, deliveredOn, stopped,
  );
}

/** The {@link Delivery} over one read copy, and the endpoint's own entry for it. A later delivery of
 *  the same message takes that entry over: the broker keeps one outstanding delivery per message, so
 *  the newest copy is the one a NAK reaches, and the entries are bounded by the messages still
 *  waiting on this endpoint rather than by how often the broker redelivered them. An earlier handle
 *  stays usable: it answers on its own subject, which the broker resolves by stream sequence.
 *
 *  Which entry a successful final answer removes follows what that answer does to the message, and
 *  the two answers differ. An ack settles the stream sequence whichever delivery carried it
 *  (SPEC §8), so nothing is waiting afterwards and the entry for this message goes even when a later
 *  delivery owns it. A nak leaves the message waiting and asks for it again, so it removes only an
 *  entry that is still this delivery's: a later delivery's entry is the copy a handoff stop has to
 *  answer, and dropping it would cost that message a prompt redelivery. An answer that could not be
 *  sent at all reached no broker, so it releases on the same terms as a nak.
 *
 *  An ack is published without waiting for the broker's confirmation, so a connection that dies
 *  between the publish and the broker leaves the message unacknowledged while this endpoint has
 *  dropped its entry. That copy is redelivered under the broker's policy after its ack wait, which is
 *  the same at-least-once posture every answer here has. */
function copyDelivery(copy: DurableCopy, ackWaitMs: number, conn: Readonly<ConnectionState>, from: BoundConsumer, deliveredOn: NatsConnection | undefined, stopped: () => boolean): Delivery {
  let settled = false;
  const send = (payload: Uint8Array, final: boolean): void => {
    if (settled) return;
    try {
      answer(conn, copy, from, deliveredOn, payload);
    } catch (e) {
      if (!stopped()) throw e;
      settled = true;
      releaseDelivery();
      return;
    }
    settled = final;
    if (final) (payload === ACK ? releaseMessage : releaseDelivery)();
  };
  const nak = (): void => send(NAK, true);
  const key = copyKey(from, copy.seq);
  /** Drop the entry only while this delivery still owns it. */
  const releaseDelivery = (): void => { if (conn.pendingDurableNaks.get(key) === nak) conn.pendingDurableNaks.delete(key); };
  /** Drop this message's entry whichever of its deliveries owns it. */
  const releaseMessage = (): void => { conn.pendingDurableNaks.delete(key); };
  conn.pendingDurableNaks.set(key, nak);
  return {
    ack: () => send(ACK, true),
    nak,
    durable: true,
    redelivery: { deliveryCount: copy.deliveryCount, ackWaitMs, working: () => send(WORKING, false) },
  };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
