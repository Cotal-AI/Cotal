import { DiscardPolicy, jetstreamManager, PubHeaders } from "@nats-io/jetstream";
import { Kvm, type KV } from "@nats-io/kv";
import type { NatsConnection } from "@nats-io/transport-node";
import { isCasLoss } from "./endpoint-records.js";
import { isStreamNotFound } from "./jetstream-missing.js";
import { spaceStreamCreationBase } from "./space-resource-creation.js";
import { token } from "./subject-grammar.js";
import { decodeDisplayLabelRecord, DISPLAY_LABEL_KIND, type DisplayLabelRecord } from "./display-label-record.js";

const MAX_WIRE_BYTES = 16_384;
const STREAM_MESSAGE_TOO_LARGE = 10054;
const encoder = new TextEncoder();
export const displayLabelBucket = (space: string) => `cotal_display_labels_${space}`;

type Store = {
  kv: KV;
  maxWireBytes(): number;
};

export async function openDisplayLabelBucket(nc: NatsConnection, space: string, create: boolean): Promise<Store> {
  if (typeof space !== "string" || space.length === 0 || token(space) !== space)
    throw new Error("display labels: invalid-space");
  const bucket = displayLabelBucket(space);
  const name = `KV_${bucket}`;
  const subject = `$KV.${bucket}.>`;
  const expected = {
    ...spaceStreamCreationBase(name, [subject]),
    discard: DiscardPolicy.New, max_msg_size: MAX_WIRE_BYTES, deny_delete: true, deny_purge: true,
  };
  const jsm = await jetstreamManager(nc);
  const existing = await jsm.streams.info(name).catch(error => {
    if (!create || !isStreamNotFound(error)) throw error;
    return undefined;
  });
  const { config } = existing ?? await jsm.streams.add(expected);
  const invariant = [
    "name", "storage", "retention", "discard", "max_msg_size", "max_msgs_per_subject", "max_age", "max_bytes", "max_msgs",
    "allow_direct", "deny_delete", "deny_purge", "allow_rollup_hdrs",
  ] as const;
  if (config.subjects?.length !== 1 || config.subjects[0] !== subject || config.mirror || config.sources?.length ||
    config.subject_transform || config.republish ||
    config.sealed || config.no_ack || config.allow_msg_ttl || config.subject_delete_marker_ttl ||
    invariant.some(key => config[key] !== expected[key]))
    throw new Error("display labels: invalid-label-bucket");
  return {
    kv: await new Kvm(nc).open(bucket, { allow_direct: false }),
    maxWireBytes: () => {
      const broker = nc.info?.max_payload;
      if (typeof broker !== "number" || !Number.isSafeInteger(broker) || broker < 1)
        throw new Error("display labels: unavailable-broker-byte-limit");
      return Math.min(broker, config.max_msg_size);
    },
  };
}

export async function readDisplayLabels(store: Store, space: string, channel: string) {
  const entry = await store.kv.get(`channel.${channel}`);
  if (!entry) return { revision: 0, version: 0, generation: 0, labels: [] as string[] };
  if (entry.operation !== "PUT" || !Number.isSafeInteger(entry.revision) || entry.revision < 1) return "invalid-label-record";
  let value: unknown;
  try { value = entry.json(); } catch { return "invalid-label-record"; }
  const record = decodeDisplayLabelRecord(value, space, channel);
  return typeof record === "string" ? record : {
    revision: entry.revision, version: record.version, generation: record.generation ?? 0, labels: record.labels,
  };
}

export async function writeDisplayLabels(store: Store, record: DisplayLabelRecord, revision: number): Promise<"stored" | "conflict" | "unknown" | "label-byte-limit"> {
  const bytes = encoder.encode(JSON.stringify(record));
  // KV.put uses this single expectation header and no operation ID; both limits include headers.
  const overhead = `NATS/1.0\r\n${PubHeaders.ExpectedLastSubjectSequenceHdr}: ${revision}\r\n\r\n`.length;
  if (bytes.length + overhead > store.maxWireBytes()) return "label-byte-limit";
  try {
    await store.kv.put(`channel.${record.channel}`, bytes, { previousSeq: revision });
    return "stored";
  } catch (error) {
    if (isCasLoss(error)) return "conflict";
    if ((error as { code?: unknown })?.code === STREAM_MESSAGE_TOO_LARGE) return "label-byte-limit";
    return "unknown";
  }
}

export async function prepareDisplayLabelPurge(nc: NatsConnection, space: string, required: boolean) {
  return openDisplayLabelBucket(nc, space, false).catch(error => {
    if (required || !isStreamNotFound(error)) throw error;
    return undefined;
  });
}

export async function inspectDisplayLabelPurge(store: Store, space: string, channel: string) {
  const before = await readDisplayLabels(store, space, channel);
  if (typeof before === "string") throw new Error(`The display label record for #${channel} could not be read.`);
  if (before.version === Number.MAX_SAFE_INTEGER) throw new Error(`The display label version for #${channel} cannot advance.`);
  return before;
}

/** Record an empty generation even if a known channel has never carried labels. */
export async function clearDisplayLabels(store: Store, space: string, channel: string, existingOnly: boolean): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = await inspectDisplayLabelPurge(store, space, channel);
    if (existingOnly && before.revision === 0) return;
    const version = before.version + 1;
    const outcome = await writeDisplayLabels(store, {
      kind: DISPLAY_LABEL_KIND, v: 1, space, channel, version, generation: version, labels: [], audit: { operation: "purge" },
    }, before.revision);
    if (outcome === "stored") return;
    if (outcome !== "conflict") throw new Error(`display label purge: ${outcome}`);
  }
  throw new Error("display label purge: concurrent edits prevented cleanup");
}
