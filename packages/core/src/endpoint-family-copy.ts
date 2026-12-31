import type { KvEntry } from "@nats-io/kv";
import type { Bucket } from "@nats-io/kv/internal";
import { DeliverPolicy } from "@nats-io/jetstream";
import type { NatsConnection } from "@nats-io/nats-core";
import { rawDigest } from "./canonical.js";
import { assertCredentialIdTail } from "./lifecycle-state.js";
import { kvScanPosition, scanKvEntries, type LiveKvEntriesOptions } from "./kv-scan.js";

export type FamilyEntry = Pick<KvEntry, "key" | "operation" | "revision" | "value">;

/** A complete family read. The witness is a row this computer revoked after that read, with the broker's own
 *  storage time. A stream that still holds it holds no older row the read did not see. */
export interface EndpointFamilyCopy {
  serverId: string;
  /** Newest revision in `entries`. */
  through: number;
  witness: { key: string; revision: number; digest: string; storedAt: string };
  entries: readonly FamilyEntry[];
}

export interface EndpointFamilyCopyStore {
  load(): EndpointFamilyCopy | undefined | Promise<EndpointFamilyCopy | undefined>;
  save(copy: EndpointFamilyCopy): Promise<void> | void;
}

export interface EndpointFamilyRead {
  mode: "copy" | "full";
  fromCopy: number;
  fromBroker: number;
}

export function familyCopyServerId(kv: Bucket): string | undefined {
  const info = (kv.jsm as Partial<{ getConnection(): NatsConnection }>).getConnection?.().info;
  // The pending-count proof relies on one current copy of the stream behind every bind. A
  // separately placed consumer in a cluster need not observe the leader's state at that instant.
  return info && !info.cluster && !info.connect_urls?.length ? info.server_id : undefined;
}

/** The row now stored at `key`, as the stream leader has it. The time stays the broker's own text, because a
 *  number cannot hold its nanoseconds. */
export async function familyWitness(kv: Bucket, key: string): Promise<EndpointFamilyCopy["witness"] | undefined> {
  const message = await kv.jsm.streams.getMessage(kv.stream, { last_by_subj: `${kv.prefix}.${key}` });
  if (!message) return;
  const { operation, revision, value } = kv.smToEntry(message);
  if (operation === "PUT") return { key, revision, digest: rawDigest(value), storedAt: message.timestamp };
}

async function witnessStored(kv: Bucket, { key, revision, digest, storedAt }: EndpointFamilyCopy["witness"]): Promise<boolean> {
  const stored = await familyWitness(kv, key);
  return stored?.revision === revision && stored.digest === digest && stored.storedAt === storedAt;
}

async function loadCopy(kv: Bucket, prefix: string, serverId: string, store: EndpointFamilyCopyStore) {
  try {
    const copy = await store.load();
    if (!copy || copy.serverId !== serverId || !Number.isSafeInteger(copy.through) || copy.through < 1) return;
    const { witness, through } = copy;
    if (!witness.key.startsWith(prefix) || !Number.isSafeInteger(witness.revision) || witness.revision <= through) return;
    assertCredentialIdTail(witness.key.slice(prefix.length), "family witness");
    const entries = new Map<string, FamilyEntry>();
    let previous = 0;
    for (const entry of copy.entries) {
      if (!entry.key.startsWith(prefix) || entries.has(entry.key) || !Number.isSafeInteger(entry.revision)
        || entry.revision <= previous || entry.revision > through
        || !["PUT", "DEL", "PURGE"].includes(entry.operation) || !(entry.value instanceof Uint8Array)) return;
      previous = entry.revision;
      entries.set(entry.key, entry);
    }
    if (await witnessStored(kv, witness)) return { entries, witness, through };
  } catch { /* An optional local copy or its witness could not be verified. */ }
}

async function position(kv: Bucket, filter: string, policy: DeliverPolicy, start?: number): Promise<number | undefined> {
  try {
    const value = await kvScanPosition(kv, filter, policy, start);
    if (Number.isSafeInteger(value) && value >= 0) return value;
  }
  catch { return undefined; }
}

export async function readEndpointFamilyCopy(kv: Bucket, prefix: string, gate: { serverId: string; freezeToken: number }, store: EndpointFamilyCopyStore, opts: LiveKvEntriesOptions) {
  const { serverId, freezeToken } = gate;
  const copy = await loadCopy(kv, prefix, serverId, store);
  if (!copy) return;
  const filter = `${prefix}>`;
  // Bracket the family snapshots with this stream revision, so a concurrent append to the family
  // cannot replace a missing row in one count with another.
  const head = await position(kv, filter, DeliverPolicy.New);
  if (head === undefined || head < freezeToken) return;
  const start = copy.through + 1;
  // A fresh bind provides the tail cardinality independently of the ordered delivery iterator.
  const [count, beforeTailCount] = await Promise.all([
    position(kv, filter, DeliverPolicy.All), position(kv, filter, DeliverPolicy.StartSequence, start),
  ]);
  // There cannot be more prefix entries on the broker than the complete scan copied.
  if (count === undefined || beforeTailCount === undefined || count - beforeTailCount > copy.entries.size) return;
  let pending = 0, delivered = 0;
  const { entries, lastDelivered } = await scanKvEntries(kv, filter, {
    ...opts,
    onConsumer: (info) => { pending = info.num_pending; },
    onProgress: (progress) => { delivered = progress.received; opts.onProgress?.(progress); },
  }, start);
  if (pending !== delivered || delivered !== entries.length || lastDelivered > head) return;
  const [afterCount, subjects, tailCount] = await Promise.all([
    position(kv, filter, DeliverPolicy.All), position(kv, filter, DeliverPolicy.LastPerSubject),
    position(kv, filter, DeliverPolicy.StartSequence, start),
  ]);
  // Other agents of the space write to this stream all the time, so its end may move on. It may not go back, and
  // no row of this family may stand after the first look.
  const [end, later] = await Promise.all([
    position(kv, filter, DeliverPolicy.New), position(kv, filter, DeliverPolicy.StartSequence, head + 1),
  ]);
  if (end === undefined || end < head || later !== 0) return;
  // The counts must agree on both sides of the scan. A disappearing tail marker cannot be mistaken
  // for a complete read, and a multi-version family uses the ordinary history scan.
  if (afterCount !== count || subjects !== count || beforeTailCount !== delivered || tailCount !== delivered
    || familyCopyServerId(kv) !== serverId) return;
  // A stream restored since the first look would answer the counts from another history.
  try { if (!await witnessStored(kv, copy.witness)) return; } catch { return; }
  if (entries.some(entry => entry.revision < start || !entry.key.startsWith(prefix))) return;
  for (const entry of entries) copy.entries.set(entry.key, entry);
  // With one stored revision per subject, merging a complete tail can only leave extra prefix
  // keys. The live count detects them even when a purge left no marker or a marker expired.
  if (copy.entries.size === count) return { entries: [...copy.entries.values()].sort((a, b) => a.revision - b.revision), through: copy.through };
}
