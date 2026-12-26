import type { NatsConnection } from "@nats-io/transport-node";
import { JetStreamError, type Consumer, type ConsumerInfo, type ConsumerMessages, type JsMsg } from "@nats-io/jetstream";

/** The bytes one pull may ask for. The broker queues what a pull asked for on the connection at once,
 *  and cuts off a connection that takes too long to read its queue. A pull bounded only by a message
 *  count can queue hundreds of megabytes of large messages, which a slow link cannot read in time,
 *  and everything else on the connection waits behind them. */
const PULL_BYTES = 4 * 1024 * 1024;

/** The most one pull asks for by default where the broker allows large messages, half of what it holds for a
 *  connection by default. A message that is larger is pulled alone. A caller that names more gets more. */
const PULL_BYTES_MOST = 32 * 1024 * 1024;

/** The message count the client puts on a pull that is bounded by bytes. */
const PULL_MESSAGES = 100;

/** The message did not fit into the bytes its pull asked for. */
const tooLarge = (error: unknown): boolean =>
  error instanceof JetStreamError && /^message size exceeds maxbytes$/i.test(error.message);

/** The messages that arrived from one consumer without acknowledgements. The broker numbers what it sends on a consumer and
 *  sends each message once, so one that is lost with its connection shows only as a hole in those numbers. */
export class Arrivals {
  private last = 0;
  /** Counts `m`, and throws when the broker sent one before it that never arrived. */
  take(m: JsMsg): void { this.upTo(m.info.deliverySequence - 1); this.last++; }
  /** For a pull that yielded nothing: throws when the broker has sent more than arrived, by the consumer's fresh `info`. */
  complete(info: Pick<ConsumerInfo, "delivered">): void { this.upTo(info.delivered.consumer_seq); }
  private upTo(sent: number): void {
    if (sent !== this.last) throw new Error("the connection broke during the read, and messages the broker had sent were lost");
  }
}

/** One pull of `bytes`, about 4 MB by default, or two messages at the payload limit in `nc.info` where that
 *  is more, up to 32 MB, and never more than the consumer allowed when its info was last read. It is read
 *  to its own end or to `pending` messages. It yields fewer when it is full, when it expired or when the
 *  connection closed. A window that yields nothing says that nothing arrived, not that nothing is left.
 *  A message that does not fit an empty pull is pulled alone, whatever its size.
 *
 *  The client takes a byte limit or a count, not both, so the broker may send up to 100 messages where
 *  `pending` is less. On a consumer without acknowledgements those are gone: a caller cannot go on with
 *  the same consumer after a window that ended at `pending` or that it left early. A pull the client
 *  repeats after a reconnect keeps its first byte limit, also when the payload limit changed.
 *
 *  `opened` gets each reader of the client before it is read, for a caller that has to stop it. Where it
 *  returns false, nothing is asked for, and that reader's subscription and timers are freed. */
export async function* pullWindow(
  nc: Pick<NatsConnection, "info">, consumer: Consumer, pending: number, expires: number,
  opened: (iter: ConsumerMessages) => boolean | void = () => {}, bytes = PULL_BYTES,
): AsyncGenerator<JsMsg, void, void> {
  if (pending <= 0) return;
  let got = 0;
  // A stored message may be larger than the payload limit of today, so only a single one goes by count.
  if (pending > 1) {
    const allowed = (await consumer.info(true)).config.max_bytes || Infinity;
    const iter = await consumer.fetch({ max_bytes: Math.min(allowed, Math.max(bytes, Math.min(PULL_BYTES_MOST, 2 * (nc.info?.max_payload ?? 0)))), expires });
    // The broker ends a full batch without a word, so it is counted here, from the client's last request:
    // after a reconnect the client asks for a full pull again, once it has yielded what it had.
    let sinceAsked = 0;
    try {
      if (opened(iter) === false) return;
      void (async () => { for await (const status of iter.status()) if (status.type === "next") sinceAsked = 0; })();
      for await (const m of iter) {
        got++; sinceAsked++;
        yield m;
        if (got >= pending || sinceAsked >= PULL_MESSAGES) return;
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
  const alone = await consumer.fetch({ max_messages: 1, expires });
  try {
    if (opened(alone) === false) return;
    yield* alone;
  } finally {
    alone.stop();
  }
}
