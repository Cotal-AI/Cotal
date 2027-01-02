import { jetstreamManager, PubHeaders, type JetStreamManager, type StreamConfig } from "@nats-io/jetstream";
import { Kvm, type KV } from "@nats-io/kv";
import type { NatsConnection } from "@nats-io/transport-node";
import { isCasLoss } from "./endpoint-records.js";
import { isStreamNotFound } from "./jetstream-missing.js";
import { DISPLAY_LABEL_RESTORE_EMPTY, displayLabelStreamConfig, restoredDisplayLabelCut, validateCanonicalBackupStreamConfig } from "./backup-config.js";
import type { DisplayLabelRestore } from "./display-label-contract.js";
import { token } from "./subject-grammar.js";
import { DISPLAY_LABEL_KEY_PREFIX, displayLabelBucket, displayLabelStream } from "./subjects.js";
import { decodeDisplayLabelRecord, DISPLAY_LABEL_KIND, type DisplayLabelRecord } from "./display-label-record.js";
import { EpEnvelopeError } from "./endpoint-error.js";
import { DISPLAY_LABEL_RESTORED_READ_ONLY, DISPLAY_LABEL_STATE_UNREADABLE } from "./display-label-commands.js";

const STREAM_MESSAGE_TOO_LARGE = 10054;
const encoder = new TextEncoder();
// These fields are present on a native first-party INFO. NATS omits false no_ack and
// discard_new_per_subject, which the canonical validator checks when they are present.
const requiredInfoFields = [
  "name", "subjects", "retention", "storage", "max_consumers", "max_msgs", "max_bytes", "max_age",
  "max_msgs_per_subject", "max_msg_size", "discard", "num_replicas", "duplicate_window", "compression",
  "allow_direct", "mirror_direct", "allow_rollup_hdrs", "deny_delete", "deny_purge", "sealed", "consumer_limits",
] as const;

type Store = {
  kv: KV;
  maxWireBytes(): number;
};

function validateLabelInfo(space: string, name: string, config: StreamConfig, allowRestoredDisplayLabels: boolean) {
  if (!config || config.name !== name || typeof config.sealed !== "boolean" ||
    requiredInfoFields.some(field => config[field] === undefined))
    throw new Error("display labels: invalid stream INFO");
  validateCanonicalBackupStreamConfig(space, name, { ...config }, { allowRestoredDisplayLabels });
}

export async function readDisplayLabelStream(jsm: JetStreamManager, space: string): Promise<{
  config: StreamConfig; created: string; lastSeq: number; restore?: DisplayLabelRestore; lost: boolean;
} | undefined> {
  const name = displayLabelStream(space);
  // Only the INFO request that asks for deleted details carries the broker's loss record.
  const info = await jsm.streams.info(name, { deleted_details: true }).catch(error => {
    if (!isStreamNotFound(error)) throw error;
    return undefined;
  });
  if (!info) return undefined;
  const { config, created, state } = info;
  const store = { config, created, lastSeq: state.last_seq, lost: state.lost !== undefined };
  validateLabelInfo(space, name, config, true);
  const cut = restoredDisplayLabelCut({ ...config });
  if (cut === undefined) return store;
  const restore: DisplayLabelRestore = config.description === DISPLAY_LABEL_RESTORE_EMPTY
    ? { restored: true, readOnly: true, history: "empty", cut: null }
    : { restored: true, readOnly: true, history: "snapshot", cut };
  return { ...store, restore };
}

export async function inspectDisplayLabelStream(jsm: JetStreamManager, space: string): Promise<{ config: StreamConfig; restore?: DisplayLabelRestore } | undefined> {
  const state = await readDisplayLabelStream(jsm, space);
  if (state?.lost) throw new Error("display labels: the broker reports lost messages in the label stream");
  return state && { config: state.config, ...(state.restore && { restore: state.restore }) };
}

export async function openDisplayLabelBucket(nc: NatsConnection, space: string, create: boolean): Promise<Store> {
  if (typeof space !== "string" || space.length === 0 || token(space) !== space)
    throw new Error("display labels: invalid-space");
  const bucket = displayLabelBucket(space);
  const name = displayLabelStream(space);
  const expected = displayLabelStreamConfig(space);
  const jsm = await jetstreamManager(nc);
  const existing = await jsm.streams.info(name).catch(error => {
    if (!create || !isStreamNotFound(error)) throw error;
    return undefined;
  });
  const { config } = existing ?? await jsm.streams.add(expected);
  validateLabelInfo(space, name, config, false);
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

export async function readDisplayLabels(store: Pick<Store, "kv"> | undefined, space: string, channel: string) {
  const entry = await store?.kv.get(`${DISPLAY_LABEL_KEY_PREFIX}${channel}`);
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
    await store.kv.put(`${DISPLAY_LABEL_KEY_PREFIX}${record.channel}`, bytes, { previousSeq: revision });
    return "stored";
  } catch (error) {
    if (isCasLoss(error)) return "conflict";
    if ((error as { code?: unknown })?.code === STREAM_MESSAGE_TOO_LARGE) return "label-byte-limit";
    return "unknown";
  }
}

export async function preflightDisplayLabelPurge(nc: NatsConnection, space: string, channel: string) {
  const readFailure = () => new EpEnvelopeError("unavailable", DISPLAY_LABEL_STATE_UNREADABLE, undefined, "not-executed");
  const state = await jetstreamManager(nc).then(jsm => readDisplayLabelStream(jsm, space)).catch(() => { throw readFailure(); });
  if (!state) return "absent";
  const row = await (async () => {
    const kv = await new Kvm(nc).open(displayLabelBucket(space), { allow_direct: false });
    return readDisplayLabels({ kv }, space, channel);
  })().catch(() => { throw readFailure(); });
  if (typeof row === "string") {
    if (state.restore) throw readFailure();
    throw new EpEnvelopeError("failed-precondition", `The display label record for #${channel} could not be read.`, undefined, "not-executed");
  }
  if (state.lost && row.labels.length === 0) return "lost";
  if (!state.restore) {
    if (row.version === Number.MAX_SAFE_INTEGER)
      throw new EpEnvelopeError("failed-precondition", `The display label version for #${channel} cannot advance.`, undefined, "not-executed");
    return "writable";
  }
  if (row.labels.length !== 0)
    throw new EpEnvelopeError("failed-precondition", DISPLAY_LABEL_RESTORED_READ_ONLY, undefined, "not-executed");
  return "restored-empty";
}

export async function inspectDisplayLabelPurge(store: Store, space: string, channel: string) {
  const unreadable = () => new EpEnvelopeError("unavailable", DISPLAY_LABEL_STATE_UNREADABLE, undefined, "not-executed");
  const before = await readDisplayLabels(store, space, channel).catch(() => { throw unreadable(); });
  if (typeof before === "string") throw unreadable();
  if (before.version === Number.MAX_SAFE_INTEGER) throw new Error(`The display label version for #${channel} cannot advance.`);
  return before;
}

/** Record an empty generation even if a known channel has never carried labels. With `existingOnly` a missing row stays missing. Answers whether a row was written. */
export async function clearDisplayLabels(store: Store, space: string, channel: string, existingOnly: boolean,
  principal?: Extract<DisplayLabelRecord["audit"], { operation: "purge" }>["principal"], beforeWrite?: () => Promise<void>): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = await inspectDisplayLabelPurge(store, space, channel).catch(error => {
      if (error instanceof EpEnvelopeError) throw error;
      throw new EpEnvelopeError("failed-precondition", (error as Error).message, undefined, "not-executed");
    });
    if (existingOnly && before.revision === 0) return false;
    const version = before.version + 1;
    await beforeWrite?.();
    const outcome = await writeDisplayLabels(store, {
      kind: DISPLAY_LABEL_KIND, v: 1, space, channel, version, generation: version, labels: [],
      audit: { operation: "purge", ...(principal && { principal }) },
    }, before.revision);
    if (outcome === "stored") return true;
    if (outcome === "unknown") throw new EpEnvelopeError("unavailable", "Display label clearing could not be confirmed.", undefined, "unknown");
    if (outcome !== "conflict") throw new EpEnvelopeError("resource-exhausted", "The display label fence would exceed the broker limit.", undefined, "not-executed");
  }
  throw new EpEnvelopeError("conflict", "Concurrent display label edits prevented clearing the labels.", undefined, "not-executed");
}
