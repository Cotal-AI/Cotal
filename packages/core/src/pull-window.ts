import type { NatsConnection } from "@nats-io/transport-node";
import { JetStreamError, type Consumer, type ConsumerMessages, type JsMsg } from "@nats-io/jetstream";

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

/** One pull of about 4 MB, or two messages at the broker's payload limit where that is more, read to its
 *  own end or to `most` messages. A message that does not fit, stored while the payload limit was
 *  higher, is pulled alone. */
async function* onePull(nc: NatsConnection, consumer: Consumer, most: number, expires: number): AsyncGenerator<JsMsg, void, void> {
  let got = 0;
  // A stored message may be larger than the payload limit of today, so only a single one goes by count.
  if (most > 1) {
    const iter: ConsumerMessages = await consumer.fetch({ max_bytes: Math.max(PULL_BYTES, 2 * (nc.info?.max_payload ?? 0)), expires });
    // The broker ends a full batch without a word, so it is counted here, from the client's last request:
    // after a reconnect the client asks for a full pull again, once it has yielded what it had.
    let sinceAsked = 0;
    void (async () => { for await (const status of iter.status()) if (status.type === "next") sinceAsked = 0; })();
    try {
      for await (const m of iter) {
        got++; sinceAsked++;
        yield m;
        if (got >= most || sinceAsked >= PULL_MESSAGES) return;
      }
      return;
    } catch (error) {
      if (!tooLarge(error)) throw error;
      // The next message starts the next pull, unless it did not even fit an empty one.
      if (got > 0) return;
    } finally {
      iter.stop();
    }
  }
  yield* await consumer.fetch({ max_messages: 1, expires });
}

/** What a finite read asks of its next {@link pullWindow}. */
export interface Window {
  /** How many messages the read still has to see. This limits the count only: when retention removed some
   *  of them, newer messages take their place, so a read that must not pass a position gives `until`. */
  pending: number;
  /** How many messages the read has seen, which is the consumer's delivery sequence. */
  delivered: number;
  /** The last stream position of the read. The window ends with the message at it. */
  until?: number | undefined;
  expires: number;
}

/** One pull of a finite read through a private consumer without acknowledgement.
 *
 *  It ends early when it is full or when it expired, so a window that yields nothing does not prove that
 *  nothing is left: {@link leftToRead} does. A message the connection lost is not sent again, so a gap in
 *  the delivery sequence throws. */
export async function* pullWindow(nc: NatsConnection, consumer: Consumer, { pending, delivered, until, expires }: Window): AsyncGenerator<JsMsg, void, void> {
  let due = delivered;
  for await (const m of onePull(nc, consumer, pending, expires)) {
    if (m.info.deliverySequence !== ++due)
      throw new Error(`history: delivery ${m.info.deliverySequence} arrived where ${due} was due, so messages of this read were lost on the way`);
    yield m;
    if (until !== undefined && m.seq >= until) return;
  }
}

/** How many messages the broker still holds for a read, asked after a window that yielded nothing. Throws
 *  when none is left but fewer than it sent have arrived. Retention can remove messages that were pending. */
export async function leftToRead(consumer: Consumer, delivered: number): Promise<number> {
  const { num_pending: left, delivered: sent } = await consumer.info();
  if (left === 0 && sent.consumer_seq !== delivered)
    throw new Error(`history: ${delivered} of the ${sent.consumer_seq} messages the broker sent arrived, so the read is not complete`);
  return left;
}
