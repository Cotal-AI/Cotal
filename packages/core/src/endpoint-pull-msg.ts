// The JetStream message handle of a copy this endpoint pulled with its own request. `@nats-io/jetstream` builds
// the same handle for its own pulls and does not export the builder. Internal: the package index does not
// re-export this module.
import type { JsMsg } from "@nats-io/jetstream";
import type { Msg } from "@nats-io/transport-node";

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

/** Wrap a message a pull request answered with, reading its delivery info from its `$JS.ACK` reply subject.
 *  Throws when the message carries none. */
export function pulledMsg(m: Msg): JsMsg {
  const tokens = (m.reply ?? "").split(".");
  if (tokens.length === 9) tokens.splice(2, 0, "_", "");
  if (tokens.length < 11 || tokens[0] !== "$JS" || tokens[1] !== "ACK") throw new Error("a pulled message carries no JetStream acknowledgement subject");
  const deliveryCount = Number(tokens[6]);
  const info = {
    domain: tokens[2] === "_" ? "" : tokens[2], account_hash: tokens[3], stream: tokens[4], consumer: tokens[5], deliveryCount,
    redelivered: deliveryCount > 1, streamSequence: Number(tokens[7]), deliverySequence: Number(tokens[8]),
    timestampNanos: Number(tokens[9]), pending: Number(tokens[10]),
  };
  return {
    info, seq: info.streamSequence, redelivered: info.redelivered, headers: m.headers, data: m.data, subject: m.subject, sid: m.sid, reply: m.reply,
    ack: () => m.respond(bytes("+ACK")),
    nak: () => m.respond(bytes("-NAK")),
    working: () => m.respond(bytes("+WPI")),
    term: () => m.respond(bytes("+TERM")),
    json: <T>() => m.json<T>(),
    string: () => m.string(),
  } as unknown as JsMsg;
}
