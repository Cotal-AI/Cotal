/**
 * The per-space bucket that holds the Manager's `prepare-dir` job records (SPEC section 8, the bucket
 * table). Every key starts with the Manager instance that wrote it, and each Manager's grant reaches
 * only its own instance's keys. The bucket refuses rollup headers, because `Nats-Rollup: all` on any
 * key a writer holds would empty every other Manager's records too. Records expire through the
 * bucket's native `max_age`; nothing sweeps them.
 */
import { jetstreamManager, type JetStreamManager, type StreamConfig } from "@nats-io/jetstream";
import { nanos } from "@nats-io/transport-node";
import { drainAndClose } from "./connection-cleanup.js";
import { dialerFor } from "./endpoint-dial.js";
import { isStreamNotFound } from "./jetstream-missing.js";
import { spaceResourceCreationConfig } from "./space-resource-creation.js";
import { standaloneConnectOpts } from "./standalone-connect.js";
import { assertLifecycleToken, token } from "./subjects.js";

/** How long a job record is kept after its last write. */
const PREPARE_DIR_JOB_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Largest stored record. A record holds a few absolute paths and short fields. */
const PREPARE_DIR_RECORD_MAX_VALUE_SIZE = 16 * 1024;

export function prepareDirBucket(space: string): string {
  return `cotal_preparedir_${token(space)}`;
}

/** Native creation inputs for the bucket. */
export function prepareDirStoreDefinition(space: string) {
  return {
    bucket: prepareDirBucket(space),
    createOptions: {
      history: 1, ttl: PREPARE_DIR_JOB_TTL_MS, max_bytes: -1, maxValueSize: PREPARE_DIR_RECORD_MAX_VALUE_SIZE,
      allow_direct: true, storage: "file" as const,
    },
    hardenAfterCreate: { allow_rollup_hdrs: false },
  };
}

/** Pure invariant check of the bucket's stream config; it never widens or repairs. Direct Get stays
 *  on because it is the only key-pinned read a grant can confine to one instance's keys. */
export function assertPrepareDirStoreConfig(config: StreamConfig, space: string): void {
  const bucket = prepareDirBucket(space);
  const drift: string[] = [];
  const subjects = JSON.stringify(config.subjects ?? []);
  if (subjects !== JSON.stringify([`$KV.${bucket}.>`])) drift.push(`subjects are ${subjects}, expected exactly ["$KV.${bucket}.>"]`);
  if (config.max_age !== nanos(PREPARE_DIR_JOB_TTL_MS)) drift.push(`max_age is ${config.max_age}, expected ${nanos(PREPARE_DIR_JOB_TTL_MS)} (7 days)`);
  if (config.allow_rollup_hdrs !== false) drift.push("allow_rollup_hdrs is not false (a rollup from one Manager's key would empty every Manager's records)");
  if (config.allow_msg_ttl === true) drift.push("allow_msg_ttl is true (a writer could set its own expiry)");
  if (config.allow_direct !== true) drift.push("allow_direct is not true (the key-pinned read rides Direct Get)");
  if (String(config.storage) !== "file") drift.push(`storage is ${config.storage}, expected file`);
  if (config.max_msgs_per_subject !== 1) drift.push(`max_msgs_per_subject is ${config.max_msgs_per_subject}, expected 1`);
  if (config.max_msg_size !== PREPARE_DIR_RECORD_MAX_VALUE_SIZE) drift.push(`max_msg_size is ${config.max_msg_size}, expected ${PREPARE_DIR_RECORD_MAX_VALUE_SIZE}`);
  if (config.mirror || config.sources?.length) drift.push("it mirrors or sources another stream");
  if (drift.length) throw new Error(`prepare-dir job store KV_${bucket} has drifted: ${drift.join("; ")} - refusing to adopt it`);
}

/** Create the bucket, or verify an existing one. Returns whether it created it. Drift fails loud. */
export async function ensurePrepareDirStore(jsm: JetStreamManager, space: string): Promise<boolean> {
  const definition = prepareDirStoreDefinition(space);
  const stream = `KV_${definition.bucket}`;
  let created = false;
  try {
    await jsm.streams.info(stream);
  } catch (error) {
    if (!isStreamNotFound(error)) throw error;
    await jsm.streams.add(spaceResourceCreationConfig({ kind: "kv", stream, ...definition, verification: "prepare-dir" }));
    created = true;
  }
  assertPrepareDirStoreConfig((await jsm.streams.info(stream)).config, space);
  return created;
}

/** The running-space path of `cotal up`: a space created before the bucket existed gets it here.
 *  Returns the backing stream when it created it. */
export async function reconcilePrepareDirStore(opts: { servers: string; space: string; creds?: string }): Promise<string | undefined> {
  const nc = await dialerFor(opts.servers)({ servers: opts.servers, ...standaloneConnectOpts({ creds: opts.creds, tls: false }) });
  try {
    return await ensurePrepareDirStore(await jetstreamManager(nc), opts.space) ? `KV_${prepareDirBucket(opts.space)}` : undefined;
  } finally {
    await drainAndClose(nc);
  }
}

/** One Manager instance's rows on the bucket: write, key-pinned read and a listing consumer, each
 *  confined to `<instanceId>.>`. A create subject's filter token must equal the body's filter, so the
 *  listing reaches no other instance's keys. Named residuals: consumer info is not name-pinned, and
 *  the create body may name a durable, which outlives the credential but still reads only this
 *  instance's keys. */
export function prepareDirGrantRows(space: string, instanceId: string): string[] {
  const bucket = prepareDirBucket(space), stream = `KV_${bucket}`;
  const own = `$KV.${bucket}.${assertLifecycleToken(instanceId, "instanceId")}.>`;
  return [
    own,
    `$JS.API.DIRECT.GET.${stream}.${own}`,
    `$JS.API.CONSUMER.CREATE.${stream}.*.${own}`,
    `$JS.API.CONSUMER.INFO.${stream}.*`,
    `$JS.FC.${stream}.>`,
  ];
}
