/** Whether a run's broker is out of reach, asked of the connection itself, and work that outlasts it. */
import { EpEnvelopeError, unansweredRequest } from "@cotal-ai/core";
import { EffectError } from "@cotal-ai/lang";
import { JetStreamError } from "@nats-io/jetstream";
import { ConnectionError, RequestError, TimeoutError, type NatsConnection } from "@nats-io/transport-node";
import { delay } from "./delay.js";

/** How long the broker may take to answer the connection's ping. */
const PONG_MS = 5_000;
/** How long after a break a failure still counts as the outage's. The broker answers a ping before its streams serve. */
const SETTLE_MS = 30_000;
const AGAIN_MS = 1_000;

/** Whether `nc` has no connection now, or one on which the broker answers no ping. The client goes on trying to
 *  reconnect. One that was closed for good does not, so there is nothing to wait for and the answer is `false`. */
export async function brokerAway(nc: NatsConnection): Promise<boolean> {
  if (nc.isClosed()) return false;
  const answered = await Promise.race([nc.rtt().then(() => true, () => false), delay(PONG_MS).then(() => false)]);
  return !answered && !nc.isClosed();
}

/** Whether a refusal decides nothing about the request: the Manager could not do its own work, as when its requests to
 *  the broker got no answer either. The error a step ends with keeps the refusal as its `cause`. */
const undecided = (refusal: unknown): boolean => ["internal", "unavailable"].includes(String((refusal as { code?: unknown } | undefined)?.code));

/** What a request ends with when the broker went away under it, or does not serve its streams yet. A long pause
 *  that has met several outages can end with `L4026`, which counts the reads that got no answer in each. */
export function brokerLost(e: unknown): boolean {
  return e instanceof TimeoutError || e instanceof ConnectionError || e instanceof JetStreamError
    || e instanceof RequestError && e.isNoResponders()
    || e instanceof EpEnvelopeError && e.code === "deadline-exceeded" && unansweredRequest(e)
    || e instanceof EffectError && e.code === "L4026"
    || e instanceof Error && undecided(e.cause);
}

/** Each connection as it was last looked at, and when it was last found to have broken. */
const known = new WeakMap<NatsConnection, { id: string; brokeAt: number }>();

/** When `nc` last broke, as far as anybody has looked. `broken` says that it does right now. */
function lastBreak(nc: NatsConnection, broken = false): number {
  // A broker takes a new id at each start and numbers its connections, so the two name one connection.
  const id = `${nc.info?.server_id}/${nc.info?.client_id}`;
  const before = known.get(nc) ?? { id, brokeAt: Number.NEGATIVE_INFINITY };
  const brokeAt = broken || before.id !== id ? performance.now() : before.brokeAt;
  known.set(nc, { id, brokeAt });
  return brokeAt;
}

/**
 * Make `attempt`, and make it again when the broker went away under it, once the broker answers. Every attempt
 * has to find what the one before left, as a resumed run's step does. A failure on a connection that held is the
 * attempt's own and is thrown, and so is every failure on a connection that is closed for good. A Manager's own
 * connections come back later than this one, so work that begins right after an outage is covered too.
 */
export async function throughOutages<T>(nc: NatsConnection, attempt: () => Promise<T>): Promise<T> {
  lastBreak(nc);
  for (;;) {
    try {
      return await attempt();
    } catch (error) {
      if (!brokerLost(error)) throw error;
      // A broker that stops says so on its streams before it ends the connection.
      await delay(AGAIN_MS);
      while (await brokerAway(nc)) {
        lastBreak(nc, true);
        await delay(AGAIN_MS);
      }
      if (nc.isClosed() || performance.now() - lastBreak(nc) >= SETTLE_MS) throw error;
    }
  }
}
