/** Whether the broker is out of reach, asked of the connection itself, and requests that outlast it. */
import { JetStreamError } from "@nats-io/jetstream";
import { ConnectionError, RequestError, TimeoutError, type NatsConnection } from "@nats-io/transport-node";
import { EpEnvelopeError, unansweredRequest } from "./endpoint-error.js";
import { isConsumerNotFound } from "./jetstream-missing.js";

/** On a timer that never holds the process open: the connection it waits for does that. */
const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms).unref());

/** How long the broker may take to answer the connection's ping. */
const PONG_MS = 5_000;
/** How long after a break a failure still counts as the outage's. The broker answers a ping before its streams serve. */
const SETTLE_MS = 30_000;
export const AGAIN_MS = 1_000;

/** Whether `nc` has no connection now, or one on which the broker answers no ping. The client goes on trying to
 *  reconnect. One that was closed for good does not, so there is nothing to wait for and the answer is `false`. */
export async function brokerAway(nc: NatsConnection): Promise<boolean> {
  if (nc.isClosed()) return false;
  const answered = await Promise.race([nc.rtt().then(() => true, () => false), delay(PONG_MS).then(() => false)]);
  return !answered && !nc.isClosed();
}

const noResponders = (e: unknown): boolean => e instanceof RequestError && e.isNoResponders();

/** What a request ends with when the broker went away under it, or does not serve its streams yet. A replay of the
 *  journal reads through a consumer that the broker keeps in memory, and that is gone when the broker is back. */
export function brokerLost(e: unknown): boolean {
  return e instanceof TimeoutError || e instanceof ConnectionError || e instanceof JetStreamError
    || noResponders(e) || e instanceof Error && noResponders(e.cause) || isConsumerNotFound(e)
    || e instanceof EpEnvelopeError && unansweredRequest(e);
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

/** Who is told that the requests on a connection wait for the broker, and when one of them last found it out of reach. */
const onWait = new WeakMap<NatsConnection, { say: () => void; at: number }>();

/** Take note of the connection a request begins on, so that `outlasted` can tell whether it broke since. */
export function watchBreaks(nc: NatsConnection): void { lastBreak(nc); }

/** Wait until the broker answers on `nc`, and say whether a failure just before is the outage's. On a connection that
 *  held, or that is closed for good, it is not. A Manager's own connections come back later than this one, so a
 *  request that begins right after an outage is covered too. A caller whose step can end meanwhile passes `over`,
 *  which ends the wait and not the look: the broker is asked at least once. */
export async function outlasted(nc: NatsConnection, over: () => boolean = () => false): Promise<boolean> {
  // A broker that stops says so on its streams before it ends the connection.
  await delay(AGAIN_MS);
  while (await brokerAway(nc)) {
    // Every request that waits finds the outage. The first one tells it.
    const told = onWait.get(nc), now = performance.now();
    if (told) { if (now - told.at >= SETTLE_MS) told.say(); told.at = now; }
    lastBreak(nc, true);
    if (over()) break;
    await delay(AGAIN_MS);
  }
  return !nc.isClosed() && performance.now() - lastBreak(nc) < SETTLE_MS;
}

/** Make `request`, and make it again when the broker went away under it, once the broker answers. Only for one that
 *  may be made twice. `over` says that nobody wants the answer any more, and ends the wait. */
export async function throughOutages<T>(nc: NatsConnection, request: () => Promise<T>, over?: () => boolean): Promise<T> {
  watchBreaks(nc);
  for (;;) {
    try {
      return await request();
    } catch (error) {
      if (!brokerLost(error) || !await outlasted(nc, over) || over?.()) throw error;
    }
  }
}

/**
 * Let every request on `nc` outlast the broker, until `over` says so. For the connection a run's effects use
 * and the one a Manager writes its goals on, and no other: all their reads and record writes are requests, and each
 * write says which revision it replaces. One that landed without its answer is refused the second time, and its
 * writer reads what is there, as it does after any lost race. The one write that names no revision asks for a
 * pause's schedule, and asking twice arms it once. Pulls and calls to a Manager are not requests of this kind.
 *
 * `waiting` is told once per outage, when the first request on `nc` finds the broker out of reach. One within
 * {@link SETTLE_MS} of the last counts as the same.
 */
export function outlastOutages(nc: NatsConnection, over?: () => boolean, waiting?: () => void): void {
  if (waiting) onWait.set(nc, { say: waiting, at: Number.NEGATIVE_INFINITY });
  const request = nc.request.bind(nc);
  nc.request = (...args) => throughOutages(nc, () => request(...args), over);
}
