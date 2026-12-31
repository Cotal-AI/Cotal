import type { JetStreamManager, StreamInfo } from "@nats-io/jetstream";
import { isStreamNotFound } from "./jetstream-missing.js";

/** The stream's info, or undefined when the broker answers that there is no such stream. A read that
 *  fails any other way (refused, timed out) says nothing about the stream, so it is thrown and never
 *  read as absence. */
export async function readStream(
  jsm: JetStreamManager,
  name: string,
  opts?: Parameters<JetStreamManager["streams"]["info"]>[1],
): Promise<StreamInfo | undefined> {
  try { return await jsm.streams.info(name, opts); }
  catch (e) { if (isStreamNotFound(e)) return undefined; throw e; }
}
