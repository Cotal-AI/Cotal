import type { NatsConnection } from "@nats-io/transport-node";
import type { Delivery } from "./types.js";

/** Pull the broker's ready backlog, including NAKed copies that CONSUMER.INFO still counts as
 *  ack-pending. The terminal 404 marks the end of ready copies; the time bound is for a broker
 *  that fails to answer, not for waiting for more messages or an ack timeout. */
export async function* pullReadyDmBatch(nc: NatsConnection, stream: string, durable: string, batch: number, ackWaitMs: number) {
  const replies = await nc.requestMany(`$JS.API.CONSUMER.MSG.NEXT.${stream}.${durable}`,
    JSON.stringify({ batch, no_wait: true }), { noMux: true, strategy: "count", maxMessages: batch, maxWait: 5_000 });
  let remaining = batch;
  for await (const message of replies) {
    if (!message.reply) {
      const status = message.headers?.code;
      if (status === 404) return;
      throw new Error(`initial DM pull for ${durable} refused: ${status ?? "missing reply subject"} ${message.headers?.description ?? ""}`.trimEnd());
    }
    // Domain-aware JetStream ack subjects insert the domain and account before the stream name.
    const reply = message.reply.split(".");
    const countIndex = reply.length === 9 ? 4 : 6;
    const deliveryCount = Number(reply[countIndex]);
    if (reply[0] !== "$JS" || reply[1] !== "ACK" || reply[countIndex - 2] !== stream || reply[countIndex - 1] !== durable ||
        !Number.isSafeInteger(deliveryCount) || deliveryCount < 1)
      throw new Error(`initial DM pull for ${durable} returned invalid delivery metadata`);
    let settled = false;
    const settle = (signal: string) => {
      if (settled) return;
      settled = true;
      message.respond(signal);
    };
    const delivery: Delivery = {
      ack: () => settle("+ACK"),
      nak: () => settle("-NAK"),
      durable: true,
      redelivery: { deliveryCount, ackWaitMs, working: () => { if (!settled) message.respond("+WPI"); } },
    };
    yield { message, delivery, term: () => settle("+TERM") };
    if (--remaining === 0) return;
  }
  throw new Error(`initial DM pull for ${durable} did not receive a complete broker reply`);
}
