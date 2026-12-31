/** The artifact index as a suite opens it: tagged rows under a fixed key, or under a served space's own. */
import type { NatsConnection } from "@nats-io/transport-node";
import type { JetStreamClient } from "@nats-io/jetstream";
import type { SecretStore } from "@cotal-ai/core";
import { artifactIndexKey } from "@cotal-ai/workspace";
import { IndexSeal, IndexTails, openIndex, type IndexRows, type IndexSet } from "../src/artifact-index-rows.js";

export const TEST_INDEX_KEY = new Uint8Array(32).fill(7);
/** A write with no fence. */
export const unfenced = { guard: () => {} };

/** The index of `space` as its daemon tags it for `store` (a store's name, or a direct store's configId). */
export async function servedIndex(nc: NatsConnection, space: string, secrets: SecretStore, store: string, markerTtlMs?: number): Promise<IndexSet> {
  return openIndex(nc, space, new IndexSeal(space, await artifactIndexKey(secrets, space), store), new IndexTails(), markerTtlMs);
}

/** An index under the fixed test key. */
export const testIndex = (nc: NatsConnection, space: string, store: string): Promise<IndexSet> =>
  openIndex(nc, space, new IndexSeal(space, TEST_INDEX_KEY, store), new IndexTails());

/** Run `work` once, right after the next message `rows` stores on `key`, before the write it belongs to goes on. */
export function afterWriteOf(rows: IndexRows, key: string, work: () => Promise<unknown>): void {
  const bound = (rows as unknown as { o: { js: Pick<JetStreamClient, "publish"> } }).o, js = bound.js;
  bound.js = { publish: async (subject, data, opts) => {
    const ack = await js.publish(subject, data, opts);
    if (subject.endsWith(`.${key}`)) { bound.js = js; await work(); }
    return ack;
  } };
}
