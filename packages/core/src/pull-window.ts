import type { NatsConnection } from "@nats-io/transport-node";
import { JetStreamError, type Consumer, type JsMsg } from "@nats-io/jetstream";

/** The bytes one pull may ask for. The broker queues what a pull asked for on the connection at once,
 *  and cuts off a connection that takes too long to read its queue. A pull bounded only by a message
 *  count can queue hundreds of megabytes of large messages, which a slow link cannot read in time,
 *  and everything else on the connection waits behind them. */
const PULL_BYTES = 4 * 1024 * 1024;

/** The message count the client puts on a pull that is bounded by bytes. */
const PULL_MESSAGES = 100;

/** The message did not fit into the bytes its pull asked for. */
const tooLarge = (error: unknown): boolean =>
  error instanceof JetStreamError && /^message size exceeds maxbytes$/i.test(error.message);

/** One pull of a finite read through a private consumer without acknowledgement, which still holds
 *  `pending` messages and has delivered `after`.
 *
 *  It asks for about 4 MB, or two messages at the broker's payload limit where that is more. The
 *  client cannot put a count on such a pull, so messages that arrived since `pending` was read may be
 *  sent too, within the same bytes; they are not yielded. A message that is larger than the window,
 *  stored while the payload limit was higher, is read alone.
 *
 *  The window ends when `pending` messages arrived, when it is full, or when the pull expired, so one
 *  that yields nothing does not prove that nothing is left: {@link assertReadEnded} does. A message
 *  the connection lost is not sent again, so a gap in the delivery sequence throws. */
export async function* pullWindow(
  nc: NatsConnection, consumer: Consumer, pending: number, after: number, expires: number,
): AsyncGenerator<JsMsg, void, void> {
  const payload = nc.info?.max_payload ?? 0;
  const bytes = Math.max(PULL_BYTES, 2 * payload);
  // So few fit whatever their size, and here the pull can carry the exact count.
  const exact = payload > 0 && pending * payload <= bytes;
  let got = 0;
  const read = async function* (iter: AsyncIterable<JsMsg> & { stop(): void }, most: number): AsyncGenerator<JsMsg, void, void> {
    try {
      for await (const m of iter) {
        got++;
        if (m.info.deliverySequence !== after + got)
          throw new Error(`history: delivery ${m.info.deliverySequence} arrived where ${after + got} was due, so messages of this read were lost on the way`);
        yield m;
        // A full batch ends the pull on the broker without a word, so it is counted here.
        if (got >= most) return;
      }
    } finally {
      iter.stop();
    }
  };
  if (exact) { yield* read(await consumer.fetch({ max_messages: pending, expires }), pending); return; }
  try {
    yield* read(await consumer.fetch({ max_bytes: bytes, expires }), Math.min(pending, PULL_MESSAGES));
  } catch (error) {
    if (!tooLarge(error)) throw error;
    // The next message starts the next window, unless it did not even fit an empty one.
    if (got === 0) yield* read(await consumer.fetch({ max_messages: 1, expires }), 1);
  }
}

/** After a window that yielded nothing: throws unless the broker has nothing left for this read and sent
 *  no more than the `delivered` messages that arrived. Retention can remove messages that were pending. */
export async function assertReadEnded(consumer: Consumer, delivered: number): Promise<void> {
  const info = await consumer.info();
  if (info.num_pending > 0)
    throw new Error(`history: the pull ended with ${info.num_pending} messages pending`);
  if (info.delivered.consumer_seq !== delivered)
    throw new Error(`history: ${delivered} of the ${info.delivered.consumer_seq} messages the broker sent arrived, so the read is not complete`);
}
