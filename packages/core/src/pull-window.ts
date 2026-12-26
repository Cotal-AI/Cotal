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

/** One pull of about 4 MB, or two messages at the broker's payload limit where that is more, read to its
 *  own end or to `pending` messages. It yields fewer when it is full, when it expired or when the
 *  connection closed. A window that yields nothing says that nothing arrived, not that nothing is left.
 *  A message that does not fit, stored while the payload limit was higher, is pulled alone.
 *
 *  The client takes a byte limit or a count, not both, so the broker may send up to 100 messages where
 *  `pending` is less. On a consumer without acknowledgements those are gone: a caller cannot go on with
 *  the same consumer after a window that ended at `pending` or that it left early. A pull the client
 *  repeats after a reconnect keeps its first byte limit, also when the payload limit changed. */
export async function* pullWindow(nc: NatsConnection, consumer: Consumer, pending: number, expires: number): AsyncGenerator<JsMsg, void, void> {
  if (pending <= 0) return;
  let got = 0;
  // A stored message may be larger than the payload limit of today, so only a single one goes by count.
  if (pending > 1) {
    const iter = await consumer.fetch({ max_bytes: Math.max(PULL_BYTES, 2 * (nc.info?.max_payload ?? 0)), expires });
    // The broker ends a full batch without a word, so it is counted here, from the client's last request:
    // after a reconnect the client asks for a full pull again, once it has yielded what it had.
    let sinceAsked = 0;
    void (async () => { for await (const status of iter.status()) if (status.type === "next") sinceAsked = 0; })();
    try {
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
  yield* await consumer.fetch({ max_messages: 1, expires });
}
