import type { JetStreamManager, StreamConfig } from "@nats-io/jetstream";
import { streamReadPolicyBaseline, validateStreamReadConfig } from "./stream-read-config.js";
import { readStream } from "./stream-read.js";

type Desired = Partial<StreamConfig> & { name: string };

/** The two options a broker leaves out of STREAM.INFO when they are off (measured on nats-server 2.14.0
 *  for every stream a repeat adds), so an absent one equals a definition that declares it false. */
const LEFT_OUT_WHEN_OFF = new Set(["no_ack", "discard_new_per_subject"]);

/** Whether `actual` is the whole of `desired`: every declared field is in the read and equal, and every
 *  other field is at the first-party baseline. The validator fills a field the read leaves out with the
 *  expected value, which suits a read of a config it already knows, but here it would take an option the
 *  broker omitted for one that is on. So a declared field missing from the read is not settled, except
 *  the two a broker omits when they are off, and the add decides. */
function settled(actual: StreamConfig, desired: Desired): boolean {
  const read = actual as unknown as Record<string, unknown>;
  for (const [key, want] of Object.entries(desired)) {
    if (read[key] !== undefined) continue;
    if (LEFT_OUT_WHEN_OFF.has(key) && want === false) continue;
    return false;
  }
  try {
    validateStreamReadConfig(desired.name, read, { ...streamReadPolicyBaseline(desired.name, desired.subjects ?? []), ...desired });
    return true;
  } catch {
    return false;
  }
}

/** Add a stream unless a read shows it already holds the whole config, so setting up a space that
 *  exists costs one read per stream and writes nothing. Every other outcome is the plain add: an absent
 *  stream is created, and one that differs is refused by the broker with its own refusal. A read that
 *  fails is thrown and never taken for an absent stream. Nothing is kept between calls. */
export async function addUnlessSettled(jsm: JetStreamManager, desired: Desired): Promise<void> {
  const found = await readStream(jsm, desired.name);
  if (found !== undefined && settled(found.config, desired)) return;
  await jsm.streams.add(desired);
}
