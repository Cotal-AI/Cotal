import type { NatsConnection } from "@nats-io/transport-node";
import { JetStreamError, type Consumer, type ConsumerMessages, type JsMsg } from "@nats-io/jetstream";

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

/** How often one read of stored messages goes on after a pull that lost messages or brought none. */
const READ_TRIES = 3;

/** The message did not fit into the bytes its pull asked for. */
const tooLarge = (error: unknown): boolean =>
  error instanceof JetStreamError && /^message size exceeds maxbytes$/i.test(error.message);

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

/** Reads stored messages in order and each once, over consumers without acknowledgements.
 *
 *  The broker sends a message of such a consumer once and numbers what it sends, so a message lost with
 *  its connection shows as a hole in those numbers. The read then goes on with a new consumer after the
 *  last message that arrived. `open` makes one after the stream position it gets, or at the read's own
 *  start while nothing has arrived. A pull that brings nothing may only have found the connection away,
 *  so the broker's count decides whether anything is left. The read throws when it still isn't whole
 *  after a few more tries, so a caller never takes a part for all of it.
 *
 *  `active` is asked before each pull and ends the read when it returns false. `pulled` runs after each
 *  pull that brought messages. */
export async function* readStored(
  nc: Pick<NatsConnection, "info">, open: (after?: number) => Promise<Consumer>,
  active: () => boolean = () => true, pulled: () => Promise<void> = async () => {},
): AsyncGenerator<JsMsg, void, void> {
  let after: number | undefined, tries = 0, whole: boolean;
  do {
    const consumer = await open(after);
    let sent = 0, pending = (await consumer.info()).num_pending;
    whole = true;
    while (whole && pending > 0) {
      if (!active()) return;
      let got = 0, held = 0;
      for await (const m of pullWindow(nc, consumer, pending, 5_000)) {
        if (m.info.deliverySequence !== sent + 1) { whole = false; break; }
        sent++; got++; held = m.info.pending; after = m.seq;
        yield m;
      }
      if (got > 0) await pulled();
      // The broker's own count with the last message leaves out messages retention removed meanwhile.
      if (whole && got > 0) { pending = Math.min(pending - got, held); continue; }
      if (whole) {
        if (!active()) return;
        const info = await consumer.info();
        whole = info.delivered.consumer_seq === sent;
        pending = info.num_pending;
        if (whole && pending === 0) return;
      }
      if (++tries > READ_TRIES) throw new Error("some stored messages did not arrive, also when they were read again");
    }
  } while (!whole);
}
