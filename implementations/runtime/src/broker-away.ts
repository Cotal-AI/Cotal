/** Whether a run's broker is out of reach, asked of the connection itself. */
import type { NatsConnection } from "@nats-io/transport-node";
import { delay } from "./delay.js";

/** How long the broker may take to answer the connection's ping. */
const PONG_MS = 5_000;

/** Whether `nc` has no connection now, or one on which the broker answers no ping. The client goes on trying to
 *  reconnect. One that was closed for good does not, so there is nothing to wait for and the answer is `false`. */
export async function brokerAway(nc: NatsConnection): Promise<boolean> {
  if (nc.isClosed()) return false;
  const answered = await Promise.race([nc.rtt().then(() => true, () => false), delay(PONG_MS).then(() => false)]);
  return !answered && !nc.isClosed();
}
