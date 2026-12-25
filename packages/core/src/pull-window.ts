import type { NatsConnection } from "@nats-io/transport-node";
import { JetStreamError, type Consumer, type JsMsg } from "@nats-io/jetstream";
import { abortReason } from "./abort-reason.js";

/** The bytes one pull may ask for. The broker queues what a pull asked for on the connection at once,
 *  and cuts off a connection that takes too long to read its queue. A pull bounded only by a message
 *  count can queue hundreds of megabytes of large messages, which a slow link cannot read in time,
 *  and everything else on the connection waits behind them. */
const PULL_BYTES = 4 * 1024 * 1024;

/** The message count the client puts on a pull that is bounded by bytes. */
const PULL_MESSAGES = 100;

function pullBytes(nc: NatsConnection): number {
  // A message larger than the whole window is never delivered, so a broker with a larger payload
  // limit gets a larger window.
  return Math.max(PULL_BYTES, 2 * (nc.info?.max_payload ?? 0));
}

/** One pull of at most `pending` messages from a finite read, bounded by bytes. Ends when they
 *  arrived, when the window is full, or when the pull expired. The caller pulls again for the rest;
 *  a window that yields nothing means that no more is coming. */
export async function* pullWindow(
  nc: NatsConnection, consumer: Consumer, pending: number, opts: { expires: number; signal?: AbortSignal },
): AsyncGenerator<JsMsg, void, void> {
  const { signal } = opts;
  signal?.throwIfAborted();
  const iter = await consumer.fetch({ max_bytes: pullBytes(nc), expires: opts.expires });
  const stop = () => iter.stop(abortReason(signal));
  signal?.addEventListener("abort", stop, { once: true });
  try {
    signal?.throwIfAborted();
    // A full batch ends the pull on the broker without a word, so it is counted here.
    const most = Math.min(pending, PULL_MESSAGES);
    let got = 0;
    try {
      for await (const m of iter) {
        got++;
        yield m;
        if (got >= most) return;
      }
    } catch (error) {
      // The next message did not fit any more. It starts the next window.
      if (!(got > 0 && error instanceof JetStreamError && /^message size exceeds maxbytes$/i.test(error.message))) throw error;
    }
    signal?.throwIfAborted();
  } finally {
    signal?.removeEventListener("abort", stop);
    iter.stop();
  }
}
