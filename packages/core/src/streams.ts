import { drainAndClose } from "./connection-cleanup.js";
import { ensureArtifactIndexStores } from "./artifact-index-stores.js";
import { eventPayloadStream } from "./event-payloads.js";
import {
  jetstream,
  jetstreamManager,
  AckPolicy,
  DeliverPolicy,
  JetStreamApiError,
  StorageType,
  type ConsumerConfig,
  type JetStreamClient,
  type JetStreamManager,
  type StreamConfig,
  type StreamInfo,
} from "@nats-io/jetstream";
import { nanos, type NatsConnection } from "@nats-io/transport-node";
import { dialerFor, isPublishPermissionDenied } from "./endpoint.js";
import { Kvm } from "@nats-io/kv";
import { Objm } from "@nats-io/obj";
import {
  spacePrefix,
  artifactBucket,
  objectStoreStream,
  chatStream,
  chatSubject,
  chatWildcard,
  displayLabelStream,
  assertValidChannel,
  isConcreteChannel,
  dmStream,
  dmDurable,
  unicastRecvFilter,
  taskStream,
  taskDurable,
  anycastServeFilter,
  presenceBucket,
  channelBucket,
  membersBucket,
  aclBucket,
  membershipBucket,
  anycastBucket,
  deliveryBucket,
  managerBucket,
  inboxStream,
  dlvStream,
  dlvSubject,
  dlvDurable,
  fanoutDurable,
  readerDurable,
} from "./subjects.js";
import { requireBrokerFloor } from "./broker-floor.js";
import { isStreamNotFound } from "./jetstream-missing.js";
import { readStream } from "./stream-read.js";
import { addUnlessSettled } from "./settled-adds.js";
import { createEndpointStreams } from "./endpoint-binding.js";
import { spacePluginStreams } from "./space-deletion-targets.js";
import { isRoutedPluginChannel } from "./endpoint-channel-route.js";
import { readPluginChannelRouteProjection } from "./plugin-channel-projection.js";
import {
  PLUGIN_CHANNEL_ROOT, PLUGIN_FANOUT_DURABLE, channelRoute, pluginChannelFilter, pluginChannelStream,
} from "./plugin-channel-route.js";
import {
  BACKUP_PLANE3_DEDUP_WINDOW_MS,
  HISTORY_NO_COUNT,
  canonicalBackupStreamConfig,
  historyLimitOf,
  historyLimitProblem,
  historyLimitStreamName,
  historyLimitStreamOf,
  validateCanonicalBackupStreamConfig,
  type HistoryLimit,
  type StoredHistoryLimitStream,
} from "./backup-config.js";
import { connectOperation, standaloneConnectOpts } from "./standalone-connect.js";
import { clearDisplayLabels, openDisplayLabelBucket, preflightDisplayLabelPurge } from "./display-label-kv.js";
import { ChannelLabelPurgeError, labelReadback, purgeDisplayLabelsOnAuth } from "./display-label-client.js";
import { EpEnvelopeError } from "./endpoint-error.js";
import { decodeBearerPrincipal } from "./endpoint-dial.js";
import { userInboxConnId } from "./subject-grammar.js";

export { standaloneConnectOpts, type StandaloneAuth } from "./standalone-connect.js";
export {
  addDeprovisionAccounting,
  DeprovisionError,
  deprovisionAgent,
  fenceLifecycleAcl,
  type DeprovisionResourceAccounting,
} from "./deprovision.js";

/** Default presence-bucket entry TTL (ms) — matches the endpoint's default liveness window. */
const PRESENCE_TTL_MS = 6_000;

/** #1356: the presence bucket is memory-backed. Its records are pure liveness that every endpoint
 *  rewrites every heartbeat and republishes after a broker restart, so durability buys nothing, while
 *  a file-backed store can latch a permanent write error that refuses every later write (and so every
 *  registering bind) until the broker restarts. Storage class is fixed at stream creation, so a bucket
 *  created file-backed by an older cotal stays file-backed until it is recreated. */
export const PRESENCE_STORAGE = StorageType.Memory;

/** The membership feed is a derived projection of CONNZ plus the durable members registry. It is
 * rebuilt in full before its heartbeat is stamped, so retaining it across a broker restart adds
 * disk I/O without preserving authority or a CAS sequence. */
export const MEMBERSHIP_STORAGE = StorageType.Memory;

/** JetStream message-dedup window on the Plane-3 streams: a `Nats-Msg-Id`
 *  (`<msgId>:<owner>:<generation>`) repeated within this window is collapsed. Sized generous (2h) so
 *  an activation-catch-up copy and a racing fan-out copy of the same message dedup even for a slow/
 *  backlogged owner. **This window IS the cross-path exactly-once correctness horizon** — two writes
 *  of the same logical copy separated by more than it (e.g. a manager crash after a DLV publish, the
 *  dinbox ack lost, the window expiring, then a re-transfer after restart) are NOT collapsed at the
 *  stream. The connector's commit-aware id-cache (`MeshAgent.ingest`) coalesces live↔durable and
 *  redelivery duplicates within a SESSION, but it is in-memory and reset on agent restart, so it is
 *  NOT a cross-restart guarantee. A persistent per-owner delivery ledger would lift the bound; not
 *  built (the 2h horizon covers the realistic crash/redelivery lag). Keep the window ≥ worst-case lag. */
export const PLANE3_DEDUP_WINDOW_MS = BACKUP_PLANE3_DEDUP_WINDOW_MS;

/** Bound on the trusted reader's in-flight (un-acked) entries per owner — an offline owner with a large
 *  backlog can't stall the reader's own redelivery by pinning unbounded pending. */
export const DINBOX_MAX_ACK_PENDING = 1000;

/** Delivery-daemon single-flight lease TTL (ms) — the bucket-level `max_age` on `cotal_delivery_<space>`.
 *  A live holder renews at ~half this; a crashed holder stops renewing and the bucket TTL expires its
 *  lease key, freeing it for a fresh daemon's CAS create. Sized well above the renew interval so a brief
 *  GC/scheduling pause never self-evicts a healthy holder, yet short enough that a crash frees the shard
 *  promptly. (The bucket holds ONLY lease keys, so a bucket TTL is exact here; per-key TTL is also
 *  available on this stack — a deliberate simplicity choice, not a capability gap. See {@link deliveryBucket}.) */
export const LEASE_TTL_MS = 30_000;

/** Manager singleton-lease TTL (ms) — the bucket-level `max_age` on `cotal_manager_<space>`. Shorter
 *  than the delivery lease so a crashed manager frees the space for a replacement promptly. Tune here
 *  (independent of the delivery lease above); the holder's pacing inside this window is
 *  {@link MANAGER_LEASE_RENEW_MS} / {@link MANAGER_LEASE_ATTEMPT_MS}. */
export const MANAGER_LEASE_TTL_MS = 10_000;

/** How often the holder refreshes its manager lease, and the deadline it gives each attempt.
 *
 *  THESE TWO NUMBERS ARE ONE BUDGET, and neither means anything alone. The TTL above is the whole
 *  window a holder has to prove it is still there. Renewing at TTL/2 with the request deadline left
 *  at the JetStream default (5s, which is also TTL/2) puts exactly ONE attempt inside the window and
 *  lets that attempt's own deadline consume the entire remainder — so a single slow round trip is
 *  terminal, by construction, on a holder that is otherwise healthy. At TTL/4 with a deadline under
 *  the period, no single attempt can spend the window and there is room to ask again.
 *
 *  HOW MUCH ROOM, EXACTLY, because "N attempts fit" is a claim about the composed path and not about
 *  these two numbers. A renew that times out is followed by a re-read with a deadline of its own, and
 *  the in-flight guard skips any tick that falls while the pair is running, so the unit to count is
 *  the pair and not the tick. On the path this budget exists for — the renew gets no answer and the
 *  re-read does — the pair costs about one deadline and three of them complete inside the TTL. Under a
 *  TOTAL blackout, where both halves spend their deadline, the pair costs two and one completes inside
 *  the TTL. Past the TTL the key expires at the broker; the holder keeps serving and, when the broker
 *  answers again, reads the key gone and puts it back. Nothing here ends the holder's process.
 *
 *  They are CLIENT-SIDE PACING ONLY. Unlike the TTL, which is written into the bucket at `cotal up`
 *  and so has to be reconciled on an existing mesh (see {@link ttlBuckets}), changing these two
 *  touches no stored config and needs no migration. */
export const MANAGER_LEASE_RENEW_MS = MANAGER_LEASE_TTL_MS / 4;
export const MANAGER_LEASE_ATTEMPT_MS = 2_000;

/** The `max_bytes` the membership KV carried before its reservation was removed. Kept only so
 *  {@link ensureMembershipStore} can recognize the stock value and release that reservation. */
export const LEGACY_MEMBERSHIP_MAX_BYTES = 64 * 1024 * 1024;

/** Maximum serialized value in the derived membership KV. One key holds one agent's normalized
 *  subscription patterns, history is one, and the feed is display-only, so an agent that exceeds
 *  this native per-message bound loses its derived view rather than reserving storage for every space. */
export const MEMBERSHIP_MAX_VALUE_SIZE = 256 * 1024;

/** Maximum serialized row in the anycast records KV (SPEC §8.1). A row holds one request and the
 *  notices it still owes. A write past this native per-message bound is refused, so its take is
 *  answered busy and the request waits rather than proceeding unrecorded. The bucket reserves no
 *  storage: history is one, and a row is removed a day after its request leaves the queue. */
export const ANYCAST_RECORD_MAX_VALUE_SIZE = 64 * 1024;

/** The `max_bytes` a per-space artifact Object Store carried before the reservation was removed:
 *  4 GiB, the stock value every store created by that code holds. Kept for ONE purpose —
 *  {@link ensureArtifactStore} recognizes it and reconciles it to `-1`, releasing the reservation.
 *  Schema inspection shares the value to name that native migration gate. It is never a new
 *  quota, a generic widening rule or permission to run the migration. */
export const LEGACY_ARTIFACT_STORE_MAX_BYTES = 4 * 1024 * 1024 * 1024;

export interface ClearSpaceHistoryResult {
  chat: number;
  dm?: number;
}

/** Native message-stream creation fields shared by bootstrap and schema planning. */
export function spaceMessageStreamConfigs(space: string, pluginChannels = false) {
  return [
    ...[chatStream(space), dmStream(space), taskStream(space), inboxStream(space), dlvStream(space)]
      .map((stream) => canonicalBackupStreamConfig(space, stream)),
    { ...canonicalBackupStreamConfig(space, chatStream(space)), name: eventPayloadStream(space), subjects: [`${spacePrefix(space)}.evp.>`] },
    ...(pluginChannels ? spacePluginStreams(space).map((stream) => canonicalBackupStreamConfig(space, stream)) : []),
  ];
}

/** Native durable registry-stream creation fields. The backup inventory stays independent. */
export function spaceRegistryStreamConfigs(space: string) {
  return [channelBucket(space), membersBucket(space), aclBucket(space)]
    .map((bucket) => canonicalBackupStreamConfig(space, `KV_${bucket}`));
}

/** Native derived-membership creation inputs, not evidence of observed membership. */
export function membershipStoreDefinition(space: string) {
  return {
    bucket: membershipBucket(space),
    createOptions: {
      history: 1,
      max_bytes: -1,
      maxValueSize: MEMBERSHIP_MAX_VALUE_SIZE,
      storage: MEMBERSHIP_STORAGE,
    },
  };
}

/** Create or verify the derived membership KV, releasing only this code's legacy reservation.
 *
 * A positive `max_bytes` reserves that whole number against the broker's `max_file_store` before
 * the bucket stores one byte. The old 64 MiB setting therefore capped spaces by disk capacity rather
 * than membership use. This bucket now reserves nothing. Its footprint is bounded by construction:
 * one key per agent, native history 1 (`max_msgs_per_subject`), and a native per-value ceiling
 * (`max_msg_size`). Reaching the broker's real file-store cap or the value ceiling refuses a write.
 *
 * Exactly the former 64 MiB cap is reconciled to `-1`. Any other positive `max_bytes` is deliberate
 * drift and is left untouched. Likewise, an existing positive value ceiling other than ours is not
 * widened or narrowed silently. The pre-bound `-1` value ceiling is upgraded to the native bound.
 * Storage is not mutable through STREAM.UPDATE. A legacy File bucket therefore refuses here until a
 * host explicitly calls {@link reconcileSpaceMemoryBuckets} with `recreateFileMembership`. */
export async function ensureMembershipStore(
  jsm: JetStreamManager,
  kvm: Kvm,
  space: string,
): Promise<void> {
  const definition = membershipStoreDefinition(space);
  const stream = `KV_${definition.bucket}`;
  const found = await readStream(jsm, stream);
  if (found === undefined) await kvm.create(definition.bucket, definition.createOptions);
  let { config } = found ?? await jsm.streams.info(stream);
  const drift: string[] = [];
  if (config.storage !== MEMBERSHIP_STORAGE)
    drift.push(
      `storage is ${config.storage}, expected ${MEMBERSHIP_STORAGE} (conversion deletes derived state and requires explicit recreateFileMembership authority)`,
    );
  if (config.max_bytes !== -1 && config.max_bytes !== LEGACY_MEMBERSHIP_MAX_BYTES)
    drift.push(`max_bytes is ${config.max_bytes}, expected -1 (a deliberate cap is not widened by setup)`);
  if (config.max_msgs_per_subject !== 1)
    drift.push(`max_msgs_per_subject is ${config.max_msgs_per_subject}, expected 1`);
  if (config.max_msg_size !== -1 && config.max_msg_size !== MEMBERSHIP_MAX_VALUE_SIZE)
    drift.push(`max_msg_size is ${config.max_msg_size}, expected ${MEMBERSHIP_MAX_VALUE_SIZE} (a deliberate value cap is not changed by setup)`);
  if (drift.length)
    throw new Error(`membership store ${stream} has drifted: ${drift.join("; ")}`);

  if (config.max_bytes === LEGACY_MEMBERSHIP_MAX_BYTES || config.max_msg_size === -1) {
    await jsm.streams.update(stream, { ...config, max_bytes: -1, max_msg_size: MEMBERSHIP_MAX_VALUE_SIZE });
    ({ config } = await jsm.streams.info(stream));
  }
  if (
    config.storage !== MEMBERSHIP_STORAGE ||
    config.max_bytes !== -1 ||
    config.max_msgs_per_subject !== 1 ||
    config.max_msg_size !== MEMBERSHIP_MAX_VALUE_SIZE
  )
    throw new Error(
      `membership store ${stream} reconcile did not take: storage=${config.storage}, max_bytes=${config.max_bytes}, ` +
      `max_msgs_per_subject=${config.max_msgs_per_subject}, max_msg_size=${config.max_msg_size}`,
    );
}

/** Native creation inputs for the delivery daemon's anycast request records (SPEC §8.1). No TTL: the
 *  daemon removes a row a day after its request leaves the queue and never while it is queued. Both
 *  space setup and the daemon create it, the daemon for a mesh that predates the bucket. */
export function anycastStoreDefinition(space: string) {
  return { bucket: anycastBucket(space), createOptions: { history: 1, max_bytes: -1, maxValueSize: ANYCAST_RECORD_MAX_VALUE_SIZE } };
}

/**
 * Create (idempotently) the five message streams for a space.
 *
 * This is **privileged**: under auth mode `STREAM.CREATE` is denied to regular agents
 * (streams are space infrastructure, not per-agent), so it runs once at setup
 * (`cotal up`) or from a permissive endpoint. The single source of the stream
 * definitions, shared by the endpoint and the setup path so they can't diverge.
 */
export async function createSpaceStreams(
  jsm: JetStreamManager,
  space: string,
  pluginChannels = false,
): Promise<void> {
  await createSpaceStreamsReading(jsm, space, pluginChannels);
}

/** {@link createSpaceStreams}, answering the config of each stream it found already there. A stream
 *  it added is absent from the answer, so a caller that wants its config reads it. */
async function createSpaceStreamsReading(
  jsm: JetStreamManager,
  space: string,
  pluginChannels: boolean,
): Promise<Map<string, StreamConfig>> {
  const found = new Map<string, StreamConfig>();
  for (const definition of spaceMessageStreamConfigs(space, pluginChannels)) {
    // The history limit of CHAT, INBOX, DLV and DM is the operator's (`cotal history limit`), so an
    // existing one of them is left as it is: an add over a different limit would refuse, and this
    // also runs on every open-mode connect. `setupSpaceStreams` checks their other settings.
    if (historyLimitStreamOf(space, definition.name) || definition.name === eventPayloadStream(space)) {
      try {
        found.set(definition.name, (await jsm.streams.info(definition.name)).config);
        continue;
      } catch (e) {
        if (!isStreamNotFound(e)) throw e;
      }
    }
    await addUnlessSettled(jsm, definition);
  }
  return found;
}

/** A history limit change the broker acknowledged and reported back. */
export interface HistoryLimitChange {
  stream: string;
  from: HistoryLimit;
  to: HistoryLimit;
}

/** The STREAM.UPDATE was submitted and neither its reply nor the read back confirmed the requested
 *  limit, so it may or may not have changed. Not retried. */
export class HistoryLimitUpdateUnknown extends Error {
  constructor(readonly stream: string, readonly requested: HistoryLimit, cause: unknown) {
    super(`the history limit update of ${stream} was submitted without a confirmed outcome, so it may or may not have taken effect`, { cause });
  }
}

/** The stream's limit moved between the caller's read and this write. */
export class HistoryLimitChanged extends Error {
  constructor(readonly stream: string, readonly kind: StoredHistoryLimitStream, readonly expected: HistoryLimit, readonly found: HistoryLimit) {
    super(`the history limit of ${stream} changed since it was read: expected ${describeHistoryLimit(kind, expected)}, found ${describeHistoryLimit(kind, found)}`);
  }
}

/** `30d, 1000 per sender` on CHAT, `no age limit, 1000 per agent` on INBOX and DLV, `no age limit,
 *  no count limit` on DM. A DM count holds per sender to each recipient. */
export function describeHistoryLimit(stream: StoredHistoryLimitStream, limit: HistoryLimit): string {
  const age = limit.maxAgeMs === 0 ? "no age limit" : formatChatAge(limit.maxAgeMs);
  const count = limit.perSubject === HISTORY_NO_COUNT ? "no count limit" : `${limit.perSubject} per ${stream === "inbox" || stream === "dlv" ? "agent" : "sender"}`;
  return `${age}, ${count}`;
}

/** An age in the largest whole unit of `d`, `h`, `m` or `s`, the form `--max-age` takes. */
export function formatChatAge(ms: number): string {
  for (const [unit, size] of [["d", 86_400_000], ["h", 3_600_000], ["m", 60_000]] as const)
    if (ms % size === 0) return `${ms / size}${unit}`;
  return `${Math.round(ms / 1000)}s`;
}

/** The config of `space`'s `stream`, refused unless every field but the history limit is canonical
 *  and the limit is one the stream may hold. `read` is a config the caller has just read from the
 *  broker; without it the stream is read here. */
async function readHistoryStreamConfig(jsm: JetStreamManager, space: string, stream: StoredHistoryLimitStream, read?: StreamConfig): Promise<StreamConfig> {
  const name = historyLimitStreamName(space, stream);
  const config = read ?? (await jsm.streams.info(name)).config;
  validateCanonicalBackupStreamConfig(space, name, config as unknown as Record<string, unknown>);
  return config;
}

/**
 * Set the history limit of `space`'s `stream` to `limit`. Only `max_age` and `max_msgs_per_subject`
 * change, over the config read for this write, after the whole of that config was checked, and the
 * config read back must still be canonical apart from them. `expected` is the limit the caller showed
 * the operator: a stream found holding another one is refused with {@link HistoryLimitChanged}. That
 * read and the update are not one atomic step, so two writers racing past the read can still
 * overwrite each other.
 *
 * A lower limit takes effect at once: the broker removes every entry older than the age and each
 * subject's entries past the count. Returns undefined when the stream already holds `limit`.
 */
export async function setHistoryLimit(
  jsm: JetStreamManager,
  space: string,
  stream: StoredHistoryLimitStream,
  limit: HistoryLimit,
  expected?: HistoryLimit,
): Promise<HistoryLimitChange | undefined> {
  const problem = historyLimitProblem(stream, limit);
  if (problem) throw new Error(`invalid ${stream} history limit: ${problem}`);
  const name = historyLimitStreamName(space, stream);
  const config = await readHistoryStreamConfig(jsm, space, stream);
  const from = historyLimitOf(config as unknown as Record<string, unknown>);
  if (expected && (from.maxAgeMs !== expected.maxAgeMs || from.perSubject !== expected.perSubject))
    throw new HistoryLimitChanged(name, stream, expected, from);
  if (from.maxAgeMs === limit.maxAgeMs && from.perSubject === limit.perSubject) return undefined;
  try {
    await jsm.streams.update(name, { ...config, max_age: nanos(limit.maxAgeMs), max_msgs_per_subject: limit.perSubject });
  } catch (e) {
    // A refusal the broker answered, or a publish it denied, changed nothing; anything else may have.
    if (e instanceof JetStreamApiError || isPublishPermissionDenied(e)) throw e;
    throw new HistoryLimitUpdateUnknown(name, limit, e);
  }
  let after: HistoryLimit;
  try {
    after = historyLimitOf((await readHistoryStreamConfig(jsm, space, stream)) as unknown as Record<string, unknown>);
  } catch (e) {
    throw new HistoryLimitUpdateUnknown(name, limit, e);
  }
  if (after.maxAgeMs !== limit.maxAgeMs || after.perSubject !== limit.perSubject)
    throw new HistoryLimitUpdateUnknown(name, limit, new Error(`${name} read back ${describeHistoryLimit(stream, after)}`));
  return { stream: name, from, to: limit };
}

/**
 * The DM inbox durable for an instance — ONE definition, used both by the privileged
 * pre-create (manager/provisioner, auth mode) and the endpoint's open-mode self-create, so
 * an idempotent re-add can never error on a config delta. The `filter_subject` binds the
 * durable to inst.<id>.* — only the privileged creator sets it, which is the whole point:
 * an agent can't create a durable filtered to someone else's inbox.
 *
 * `inactive_threshold` is set ONLY when the caller passes one — i.e. the open-mode
 * self-create, where the agent owns the durable and a threshold cleanly retires its inbox
 * after it departs. The privileged auth pre-create OMITS it: the agent BINDS-only and is
 * denied CONSUMER.CREATE, so a threshold would retire the durable before a late/relaunched
 * agent binds it, and the bind would then fail permanently ("consumer not found"). Persisting
 * it is the price of bind-only; explicit cleanup on agent-stop is a follow-up.
 */
export function dmDurableConfig(
  space: string,
  owner: string,
  actor: string,
  lifecycleUid: string,
  opts: { ackWaitMs?: number; inactiveThresholdMs?: number; activationFrontier?: number } = {},
): Partial<ConsumerConfig> {
  // The DM SUBJECTS (`inst.>`) keep the alias grammar (SPEC §13.1 cross-plane scoping), so the
  // lifecycle scoping lives in the consumer: the NAME carries the uid (exact-name deprovision) and
  // delivery starts at the ACTIVATION FRONTIER — the DM stream sequence captured when this lifecycle
  // was provisioned — so a same-alias successor inherits none of the predecessor's pending DMs
  // (SPEC §8). `activationFrontier` = that captured `last_seq`; delivery begins at frontier+1.
  // Callers that provision a genuinely fresh lifecycle pass the sequence they captured; 0 = from the
  // stream start (an explicit choice, e.g. a stream created after the lifecycle in tests).
  const frontier = opts.activationFrontier ?? 0;
  if (!Number.isInteger(frontier) || frontier < 0)
    throw new Error(`dmDurableConfig activationFrontier must be a non-negative integer, got ${String(frontier)}`);
  const cfg: Partial<ConsumerConfig> = {
    durable_name: dmDurable(owner, actor, lifecycleUid),
    filter_subject: unicastRecvFilter(space, owner, actor), // inst.<owner>.<actor>.> — every DM to me
    ack_policy: AckPolicy.Explicit,
    ack_wait: nanos(opts.ackWaitMs ?? 60_000),
    ...(frontier > 0
      ? { deliver_policy: DeliverPolicy.StartSequence, opt_start_seq: frontier + 1 }
      : { deliver_policy: DeliverPolicy.All }),
  };
  if (opts.inactiveThresholdMs) cfg.inactive_threshold = nanos(opts.inactiveThresholdMs);
  return cfg;
}

/**
 * The TASK work-queue durable for a role — ONE definition, shared by the privileged
 * pre-create (auth mode) and the endpoint's open-mode self-create. The durable is shared
 * across all instances of a role (queue group); the privileged creator sets the
 * filter_subject to svc.<role>.> so an agent can't bind a consumer filtered to another
 * role's queue (the same create-time-filter attack surface as DM). Idempotent per role.
 */
export function taskDurableConfig(
  space: string,
  role: string,
  opts: { ackWaitMs?: number } = {},
): Partial<ConsumerConfig> {
  return {
    durable_name: taskDurable(role),
    filter_subject: anycastServeFilter(space, role), // svc.<role>.> — every anycast to the role
    ack_policy: AckPolicy.Explicit,
    ack_wait: nanos(opts.ackWaitMs ?? 60_000),
  };
}

// ---- Plane-3 consumers (SPEC §8) ----

/** The single privileged trusted-reader consumer over the WHOLE INBOX (mixed pre-auth) store
 *  (`dinbox.>`, all owners) — created + bound only by the manager. Explicit ack: the reader holds an
 *  entry un-acked until it has transferred the re-authorized copy to DLV (a crash before transfer
 *  redelivers). `max_ack_pending` bounds the reader's in-flight set. The per-message owner is
 *  recovered from the subject (`parseDinboxOwner`). */
export function inboxReaderConfig(
  space: string,
  opts: { ackWaitMs?: number; shard?: number; shards?: number } = {},
): Partial<ConsumerConfig> {
  return {
    durable_name: readerDurable(opts.shard, opts.shards),
    filter_subject: `${spacePrefix(space)}.dinbox.>`,
    ack_policy: AckPolicy.Explicit,
    ack_wait: nanos(opts.ackWaitMs ?? 60_000),
    deliver_policy: DeliverPolicy.All,
    max_ack_pending: DINBOX_MAX_ACK_PENDING,
  };
}

/** An agent's bind-only per-member DELIVER consumer (mirrors {@link dmDurableConfig}): the provisioner
 *  pre-creates it filtered to `dlv.<owner>`; the agent BINDS it (denied CREATE on DLV) and acks via
 *  native JetStream — the §8 "equivalent per-member at-least-once mechanism with the same ack
 *  semantics". `inactive_threshold` only for an open-mode self-create (none today; Plane-3 is
 *  auth-only). */
export function dlvDurableConfig(
  space: string,
  owner: string,
  actor: string,
  lifecycleUid: string,
  opts: { ackWaitMs?: number; inactiveThresholdMs?: number } = {},
): Partial<ConsumerConfig> {
  const cfg: Partial<ConsumerConfig> = {
    durable_name: dlvDurable(owner, actor, lifecycleUid),
    // dlv subjects are lifecycle-scoped (SPEC §13.1/Appendix): the reader hands off to THIS
    // lifecycle's subject, so the filter itself confines the successor — no frontier needed here.
    filter_subject: dlvSubject(space, owner, actor, lifecycleUid),
    ack_policy: AckPolicy.Explicit,
    ack_wait: nanos(opts.ackWaitMs ?? 60_000),
    deliver_policy: DeliverPolicy.All,
  };
  if (opts.inactiveThresholdMs) cfg.inactive_threshold = nanos(opts.inactiveThresholdMs);
  return cfg;
}

/** The single privileged fan-out consumer on CHAT (manager-pumped; routing, not auth).
 *  `DeliverPolicy.New` at creation (pre-existing backlog is pre-membership); a DURABLE, so on a
 *  manager restart it resumes from its ack cursor and fans out the gap, idempotent via `Nats-Msg-Id`. */
export function fanoutDurableConfig(
  space: string,
  opts: { ackWaitMs?: number; shard?: number; shards?: number } = {},
): Partial<ConsumerConfig> {
  return {
    durable_name: fanoutDurable(opts.shard, opts.shards),
    filter_subject: chatWildcard(space),
    ack_policy: AckPolicy.Explicit,
    ack_wait: nanos(opts.ackWaitMs ?? 60_000),
    deliver_policy: DeliverPolicy.New,
  };
}

/** The shared plugin history fan-out starts at the live frontier. */
export function pluginFanoutDurableConfig(space: string, opts: { ackWaitMs?: number } = {}): Partial<ConsumerConfig> {
  return { ...fanoutDurableConfig(space, opts), durable_name: PLUGIN_FANOUT_DURABLE, filter_subject: pluginChannelFilter(space) };
}

/** Connect with the given (privileged) creds, create the space's streams, and disconnect.
 *  Used by `cotal up` to pre-create streams once at setup. */
export const TTL_RECONCILE_CANARY_KEY = "_cotal_ttl_reconcile";
const TTL_RECONCILE_POLL_MS = 100;
const TTL_RECONCILE_GRACE_MS = 2_000;

/** The server accepted and reported a TTL update, but its backing store did not enforce it. */
export class TtlPersistenceError extends Error {
  constructor(readonly stream: string, readonly ttlMs: number, readonly canarySubject: string) {
    super(
      `TTL reconcile persistence failed for ${stream}: the server accepted max_age=${ttlMs}ms, ` +
      "but the backing store did not persist or enforce it (the enforcement canary remained past max_age plus grace)",
    );
    this.name = "TtlPersistenceError";
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function ttlCanaryCount(
  jsm: JetStreamManager,
  streamName: string,
  canarySubject: string,
): Promise<number> {
  const info = await jsm.streams.info(streamName, { subjects_filter: canarySubject });
  return info.state.subjects?.[canarySubject] ?? 0;
}

async function awaitTtlCanaryExpiry(
  jsm: JetStreamManager,
  streamName: string,
  canarySubject: string,
  ttlMs: number,
): Promise<void> {
  const deadline = Date.now() + ttlMs + TTL_RECONCILE_GRACE_MS;
  while (Date.now() <= deadline) {
    if (await ttlCanaryCount(jsm, streamName, canarySubject) === 0) return;
    await sleep(Math.min(TTL_RECONCILE_POLL_MS, Math.max(1, deadline - Date.now())));
  }
  throw new TtlPersistenceError(streamName, ttlMs, canarySubject);
}

/** #286/#404: reconcile a TTL'd KV bucket and prove the backing store enforces the result.
 *
 * `STREAM.INFO` alone is not evidence. nats-server updates the stream's in-memory config before asking
 * the backing store to persist it, ignores the store's `UpdateConfig` error, and serves INFO from the
 * in-memory copy. A file-store metadata fault can therefore report UPDATE success and the requested
 * `max_age` while the store rolls back and never starts age enforcement.
 *
 * Before an update, this writes a durable marker on a reserved KV subject so an interrupted or false-green
 * attempt cannot disappear behind a later matching INFO read. After the update, it writes the enforcement
 * canary on that same subject and waits for subject-filtered stream state to report it gone within
 * `max_age` plus fixed grace. The post-update write is the timed proof even when the prior TTL was shorter
 * and expired the marker during the update. A clean matching bucket has no canary and stays a fast read-only
 * no-op. The transition is proof of enforcement rather than config: the false-green store leaves the canary
 * present and causes a named {@link TtlPersistenceError}, which `cotal up` surfaces. Successful canaries
 * self-delete through the policy they verify. */
export function reconcileBucketTtl(
  jsm: JetStreamManager,
  js: Pick<JetStreamClient, "publish">,
  streamName: string,
  bucket: string,
  ttlMs: number,
): Promise<TtlReconciled | undefined> {
  return reconcileTtl(jsm, js, streamName, bucket, ttlMs);
}

/** {@link reconcileBucketTtl} from `read`, the caller's own read of this stream taken with the canary
 *  subject as `subjects_filter` and with no change made to it since. It answers the config and the
 *  canary count together, so a settled bucket costs that one request. Every read made after a change
 *  is fresh. */
async function reconcileTtl(
  jsm: JetStreamManager,
  js: Pick<JetStreamClient, "publish">,
  streamName: string,
  bucket: string,
  ttlMs: number,
  read?: StreamInfo,
): Promise<TtlReconciled | undefined> {
  const wantNs = nanos(ttlMs);
  const canarySubject = `$KV.${bucket}.${TTL_RECONCILE_CANARY_KEY}`;
  const info = read ?? await jsm.streams.info(streamName);
  // A prior attempt may have left its durable canary behind. Reissue the desired config in case the
  // store recovered, then prove it. Never accept the matching in-memory config on its own.
  if (info.config.max_age === wantNs) {
    const pending = read ? read.state.subjects?.[canarySubject] ?? 0 : await ttlCanaryCount(jsm, streamName, canarySubject);
    if (pending === 0) return undefined;
    const dupNs = Math.min(info.config.duplicate_window ?? wantNs, wantNs);
    await jsm.streams.update(streamName, { max_age: wantNs, duplicate_window: dupNs });
    await js.publish(canarySubject, new TextEncoder().encode("cotal ttl enforcement canary"));
    await awaitTtlCanaryExpiry(jsm, streamName, canarySubject, ttlMs);
    return undefined;
  }
  const fromNs = info.config.max_age;
  const dupNs = Math.min(info.config.duplicate_window ?? wantNs, wantNs); // NATS constraint: duplicate_window <= max_age
  await js.publish(canarySubject, new TextEncoder().encode("cotal ttl enforcement canary"));
  await jsm.streams.update(streamName, { max_age: wantNs, duplicate_window: dupNs });
  const after = await jsm.streams.info(streamName);
  if (after.config.max_age !== wantNs)
    throw new Error(`TTL reconcile failed for ${streamName}: max_age is ${after.config.max_age}ns, expected ${wantNs}ns (the STREAM.UPDATE did not take)`);
  // Both fields are read back, not just the one we came for. On a CONFORMING server this cannot
  // fail: NATS validates the whole StreamConfig (including `duplicate_window <= max_age`) and then
  // applies it as ONE replacement — or one Raft stream assignment in cluster mode — so a partial
  // apply that took `max_age` and dropped the window is not a supported outcome. The check exists
  // because the read-back's whole purpose is to not depend on the server behaving as documented:
  // verifying only the field we set would leave the guarantee resting on the same assumption it was
  // written to remove. (Semantics confirmed at the NATS source rather than reasoned from our seam.)
  if ((after.config.duplicate_window ?? 0) > wantNs)
    throw new Error(`TTL reconcile left ${streamName} inconsistent: duplicate_window is ${after.config.duplicate_window}ns, which exceeds max_age ${wantNs}ns (a conforming server rejects this combination, so the update was applied partially)`);
  await js.publish(canarySubject, new TextEncoder().encode("cotal ttl enforcement canary"));
  await awaitTtlCanaryExpiry(jsm, streamName, canarySubject, ttlMs);
  return { stream: streamName, fromMs: fromNs / 1e6, toMs: wantNs / 1e6 };
}

/** The TTL'd buckets and their intended `max_age`, in ONE place — and the ONLY place any of them is
 *  created.
 *
 *  Creation is DRIVEN from this list, not merely checked against it. That distinction is the whole
 *  point: an earlier version had the reconcile paths read the list while `setupSpaceStreams` still
 *  named each `kvm.create(..., { ttl })` separately, and claimed in this comment that a bucket could
 *  therefore "never" be TTL'd on one path and forgotten on the other. It could — a fourth bucket
 *  added at a create site would have been created with a TTL and never reconciled, which is #286's
 *  shape exactly, recreated by the fix for it. (Caught in review; the claim was false when written.)
 *  Now a TTL'd bucket cannot be created without appearing here, so it cannot be missed on upgrade.
 *
 *  NOT mode-gated: an open mesh carries the same buckets and drifts identically. */
export function ttlBuckets(space: string): ReadonlyArray<readonly [string, number, StorageType]> {
  return [
    // Presence (liveness): dead agents' records must age out, or the roster reports a despawned
    // agent as live. Pre-created so agents, denied KV stream-create, can open it.
    [presenceBucket(space), PRESENCE_TTL_MS, PRESENCE_STORAGE],
    // Delivery-daemon single-flight lease + readiness: bucket-level TTL so a crashed holder's lease
    // auto-expires and a fresh daemon can re-acquire. Lease keys only, `delivery`-cred write,
    // world-readable (the non-gating delivery-health surface).
    [deliveryBucket(space), LEASE_TTL_MS, StorageType.File],
    // Manager singleton lease, same shape as the delivery lease. Pre-created so the long-lived
    // supervisor can lease-bind OPEN-ONLY (closure (ii), residual 2) — it holds no STREAM.CREATE.
    // Config matches `managerLeaseRegistry()`'s create-first exactly, so that path stays idempotent.
    [managerBucket(space), MANAGER_LEASE_TTL_MS, StorageType.File],
  ] as const;
}

/** What a reconcile actually CHANGED. Returned (rather than logged inside) so the caller can report
 *  it: a `cotal up` against a running mesh now performs a config write, and a write the operator
 *  cannot see is the kind of silent behaviour this change exists to remove. `undefined` means the
 *  bucket already carried the intended TTL and nothing was written. */
export type TtlReconciled = { stream: string; fromMs: number; toMs: number; recreated?: true };

/** A Memory-backed derived bucket that was recreated, including an explicit legacy File conversion. */
export type MemoryBucketReconciled = {
  stream: string;
  recreated: true;
  convertedFromFile?: true;
};

export type SpaceMemoryReconciled = TtlReconciled | MemoryBucketReconciled;

/** A legacy File-backed membership feed needs an explicit destructive conversion. It is derived
 * state, but the deletion right stays off the provisioner credential. In auth mode this option
 * therefore carries a separate, membership-stream-pinned recreate credential. On an open mesh the
 * object is still required as explicit operator consent and its `creds` member stays absent. */
export interface RecreateFileMembership {
  creds?: string;
}

async function membershipStorage(
  jsm: JetStreamManager,
  space: string,
): Promise<StorageType | undefined> {
  try {
    return (await jsm.streams.info(`KV_${membershipBucket(space)}`)).config.storage;
  } catch (error) {
    if (isStreamNotFound(error)) return undefined;
    throw error;
  }
}

async function deleteLegacyMembershipStore(opts: {
  servers: string;
  space: string;
  creds?: string;
}): Promise<void> {
  const nc = await dialerFor(opts.servers)({
    servers: opts.servers,
    ...standaloneConnectOpts({ creds: opts.creds, tls: false }),
  });
  try {
    requireBrokerFloor(nc);
    const jsm = await jetstreamManager(nc);
    const stream = `KV_${membershipBucket(opts.space)}`;
    const info = await jsm.streams.info(stream);
    if (info.config.storage !== StorageType.File)
      throw new Error(
        `membership store ${stream} changed before explicit conversion: storage is ${info.config.storage}, expected file; nothing was deleted`,
      );
    await jsm.streams.delete(stream);
  } finally {
    await drainAndClose(nc);
  }
}

/** Explicitly replace one legacy File-backed derived membership stream with its canonical empty
 * Memory-backed form. Every membership writer and reader must be stopped by the host before this
 * call. `recreateCreds` can only inspect/delete that one stream; `provisionerCreds` can create and
 * verify the replacement but cannot delete it. No other stream or bucket is read or changed. */
export async function recreateMembershipStore(opts: {
  servers: string;
  space: string;
  provisionerCreds?: string;
  recreateCreds?: string;
}): Promise<MemoryBucketReconciled> {
  await deleteLegacyMembershipStore({
    servers: opts.servers,
    space: opts.space,
    creds: opts.recreateCreds,
  });
  const nc = await dialerFor(opts.servers)({
    servers: opts.servers,
    ...standaloneConnectOpts({ creds: opts.provisionerCreds, tls: false }),
  });
  try {
    requireBrokerFloor(nc);
    await ensureMembershipStore(await jetstreamManager(nc), new Kvm(nc), opts.space);
  } finally {
    await drainAndClose(nc);
  }
  return {
    stream: `KV_${membershipBucket(opts.space)}`,
    recreated: true,
    convertedFromFile: true,
  };
}

/** Reconcile all three TTL'd buckets plus the derived membership Memory bucket for a space.
 *
 *  Exists because `setupSpaceStreams` is only reachable on the CREATE path (`cotal up` starting a
 *  mesh), while the drifted-bucket case this fixes is by definition a mesh that is ALREADY RUNNING —
 *  an old deployment being upgraded in place. That path starts nothing and so must not run the
 *  create-everything routine; it needs exactly the reconcile and nothing else. Memory-backed
 *  presence and derived membership disappear on a broker restart, so missing copies are recreated
 *  from their canonical definitions and reported `recreated`. A missing File bucket is lost state
 *  and still refuses. A present legacy File membership bucket refuses until the host explicitly
 *  converts it while every membership writer and reader is stopped.
 *
 *  Read-first by construction: each bucket is skipped when its config already matches, so a
 *  steady-state repeat issues four `STREAM.INFO` reads and zero writes. Returns only the buckets it
 *  changed. `creds` is omitted on an open mesh, exactly as `setupSpaceStreams` documents. */
export async function reconcileSpaceMemoryBuckets(opts: {
  servers: string;
  space: string;
  /** Privileged creds for an authed mesh; omit on an open mesh (a bare connection has the rights). */
  creds?: string;
  /** Explicitly delete a legacy File-backed derived membership feed before recreating it in Memory. */
  recreateFileMembership?: RecreateFileMembership;
}): Promise<SpaceMemoryReconciled[]> {
  let converted: MemoryBucketReconciled | undefined;
  if (opts.recreateFileMembership) {
    converted = await recreateMembershipStore({
      servers: opts.servers,
      space: opts.space,
      provisionerCreds: opts.creds,
      recreateCreds: opts.recreateFileMembership.creds,
    });
  }
  const nc = await dialerFor(opts.servers)({ servers: opts.servers, ...standaloneConnectOpts({ creds: opts.creds, tls: false }) });
  try {
    // SPEC §13.12: the control surface requires nats-server >= 2.12; this runs on every
    // fresh connection, including reconnects.
    requireBrokerFloor(nc);
    const jsm = await jetstreamManager(nc);
    const js = jetstream(nc);
    const kvm = new Kvm(nc);
    const reconciled: SpaceMemoryReconciled[] = converted ? [converted] : [];
    const ttlReconciled = await Promise.all(
      ttlBuckets(opts.space).map(async ([bucket, ttl, storage]): Promise<TtlReconciled | undefined> => {
        try {
          return await reconcileBucketTtl(jsm, js, `KV_${bucket}`, bucket, ttl);
        } catch (e) {
          if (storage !== StorageType.Memory || !isStreamNotFound(e)) throw e;
          await kvm.create(bucket, { ttl, storage });
          return { stream: `KV_${bucket}`, fromMs: 0, toMs: ttl, recreated: true };
        }
      }),
    );
    reconciled.push(...ttlReconciled.filter((done): done is TtlReconciled => done !== undefined));

    const stream = `KV_${membershipBucket(opts.space)}`;
    const storage = await membershipStorage(jsm, opts.space);
    if (storage === StorageType.File) {
      throw new Error(
        `membership store ${stream} is file-backed legacy derived state; refusing silent deletion. ` +
        "Stop every membership writer/reader and call recreateMembershipStore, or pass recreateFileMembership to reconcileSpaceMemoryBuckets, under the exact recreate authority",
      );
    } else if (storage === undefined) {
      await ensureMembershipStore(jsm, kvm, opts.space);
      reconciled.push({ stream, recreated: true });
    } else {
      await ensureMembershipStore(jsm, kvm, opts.space);
    }
    return reconciled;
  } finally {
    await drainAndClose(nc);
  }
}

/** Compatibility name for callers that reconcile TTLs. The operation also restores missing
 * Memory-backed derived buckets, but never opts into File membership conversion. */
export async function reconcileSpaceTtls(opts: {
  servers: string;
  space: string;
  creds?: string;
}): Promise<SpaceMemoryReconciled[]> {
  return reconcileSpaceMemoryBuckets(opts);
}

/** Native object-store creation inputs. Binding, bounds and legacy-cap checks stay
 *  in {@link ensureArtifactStore}; SDK-derived fields are not inferred by schema planning. */
export function artifactStoreDefinition(space: string) {
  return { bucket: artifactBucket(space), createOptions: { max_bytes: -1 } };
}

/**
 * Create the space's artifact Object Store, or VERIFY an existing one — never silently adopt it.
 *
 * `Objm.create(bucket, { max_bytes })` is create-if-MISSING. Measured on nats-server 2.14.4 with
 * `@nats-io/obj` 3.4.0: creating at `max_bytes: 1024`, then calling create again with `4096`, leaves
 * the stream at **1024** — it neither updates the config nor refuses. A bare `create()` with no
 * options does the same.
 *
 * That makes create-alone actively dangerous here, because {@link setupSpaceStreams} is idempotent
 * and re-runs on every `cotal up`: a store an operator shaped by hand would be adopted forever while
 * the code read as if it had configured it. So: create, then read the config back and refuse loudly
 * on drift. Same create-or-verify discipline `ensureAuthorityStores` already uses, and the same
 * reason: an idempotent setup path must either converge the resource or report that it cannot.
 *
 * THE STORE CARRIES NO BYTE CAP (`max_bytes: -1`), AND THAT IS THE POINT. A stream created with a
 * positive `max_bytes` has that whole number RESERVED against the server's `max_file_store` the
 * moment it is created, empty or not, and once the reservations would pass the cap nats-server
 * refuses the next stream with JetStream error 10047 (`insufficient storage resources available`).
 * Reproduced: under `max_file_store: 9 GiB`, two spaces provisioned, the third refused with 10047,
 * `reserved_storage` 8.19 GiB and 0 bytes actually stored. A per-space quota that reserves 4 GiB
 * therefore bounds how many SPACES a broker can hold rather than how many bytes a space can write.
 *
 * At `-1` the store reserves nothing and its writes are refused once the broker's REAL file-store
 * usage reaches `max_file_store` — which is how the space's chat, DM, inbox and delivery streams are
 * already bounded (`baseConfig` in `backup-config.ts` gives them `max_bytes: -1`). `discard: new`
 * still means reaching that bound REFUSES the put rather than evicting an artifact whose reference
 * is already published.
 *
 * A store at exactly the legacy stock 4 GiB is UPDATED to `-1` and read back, which is what releases
 * the reservation on an existing mesh. Any OTHER positive `max_bytes` is somebody's deliberate
 * decision and is still refused as drift: this path never silently widens a bound it did not set.
 */
export async function ensureArtifactStore(nc: NatsConnection, space: string): Promise<void> {
  const definition = artifactStoreDefinition(space);
  const bucket = definition.bucket;
  const stream = objectStoreStream(bucket);
  // `checkAPI: false`: the account check is the caller's. `setupSpaceStreams` and the restore in
  // `implementations/cli/src/lib/restore-streams.ts` each run `jetstreamManager(nc)` on this same
  // connection before they reach here, so a repeat here only adds a request to a call that answers it.
  const jsm = await jetstreamManager(nc, { checkAPI: false });
  const found = await readStream(jsm, stream);
  if (found === undefined) await new Objm(jetstream(nc, { checkAPI: false })).create(bucket, definition.createOptions);
  let { config } = found ?? await jsm.streams.info(stream);
  // LEGACY RECONCILE, and only the legacy value. A store created by the code that set a 4 GiB cap is
  // still holding 4 GiB of the broker's `max_file_store` reserved against it, so leaving it alone
  // would leave the defect in place on every existing mesh. Update it to -1 and READ IT BACK: an
  // update the broker accepts without applying is the failure this path must not report as success.
  if (config.max_bytes === LEGACY_ARTIFACT_STORE_MAX_BYTES) {
    await jsm.streams.update(stream, { ...config, max_bytes: -1 });
    ({ config } = await jsm.streams.info(stream));
    if (config.max_bytes !== -1)
      throw new Error(
        `artifact store ${stream} is still at the legacy ${LEGACY_ARTIFACT_STORE_MAX_BYTES}-byte cap after ` +
        `the reconcile (max_bytes read back as ${config.max_bytes}): the STREAM.UPDATE did not take, so the ` +
        `broker is still reserving that capacity against its file store`,
      );
  }
  assertArtifactStoreConfig(config, space);
}

/** Pure native artifact-store invariant checks. The legacy-cap update and broker readback
 *  remain in {@link ensureArtifactStore}; this function never widens a bound or writes. */
export function assertArtifactStoreConfig(config: StreamConfig, space: string): void {
  const bucket = artifactBucket(space), stream = objectStoreStream(bucket);
  const drift: string[] = [];
  // SUBJECTS FIRST, because they decide whether this is an object store AT ALL. A stream created
  // under the right name with the right cap and the right discard, but bound to other subjects, is
  // adopted by a cap-only check while artifact puts can never land - and setup reports success.
  // (Measured: a stream named OBJ_<bucket> over `foreign.capture.>` survived setup untouched.)
  const want = [`$O.${bucket}.C.>`, `$O.${bucket}.M.>`];
  if (JSON.stringify(config.subjects ?? []) !== JSON.stringify(want))
    drift.push(`subjects are ${JSON.stringify(config.subjects ?? [])}, expected ${JSON.stringify(want)}`);
  // A MIRROR or SOURCE under this name makes the space's artifact store a view of someone else's
  // stream. Nothing about the cap would look wrong; the bytes would simply not be the space's own.
  if (config.mirror) drift.push("it is a MIRROR of another stream");
  if (config.sources?.length) drift.push(`it SOURCES ${config.sources.length} other stream(s)`);
  // A positive cap that is NOT the legacy stock value was set deliberately by someone else, and the
  // ensureArtifactStore reconciles only its own legacy value before calling this check. The pure
  // checker widens nothing: a bound this code did not set is not a bound it may remove.
  if (config.max_bytes !== -1)
    drift.push(`max_bytes is ${config.max_bytes}, expected -1 (a deliberate cap is not widened by setup)`);
  // `discard: new` is what makes a full store REFUSE a put instead of evicting a live artifact whose
  // reference is already published. Drift here is silent data loss, not a capacity difference.
  if (String(config.discard) !== "new") drift.push(`discard is ${config.discard}, expected new`);
  // File storage: memory-backed artifacts vanish on a broker restart while every published reference
  // survives, which turns a restart into a wave of unresolvable references.
  if (String(config.storage) !== "file") drift.push(`storage is ${config.storage}, expected file`);
  // Limits retention: any interest/work-queue retention DELETES messages once consumed, so a fetch
  // would destroy the artifact it just read.
  if (String(config.retention) !== "limits") drift.push(`retention is ${config.retention}, expected limits`);
  // Rollup headers: WRITE-CRITICAL, and measured rather than assumed. With `allow_rollup_hdrs:false`
  // on an otherwise canonical store, `put` fails outright with "rollup not permitted" - the object
  // store uses a rollup to replace an object's metadata. So a store drifted here accepts setup and
  // then rejects every artifact, which is the worst shape: green provisioning, broken feature.
  // `allow_direct` MUST be true, and the reason changed with the artifacts service. The stock client
  // reads metadata with STREAM.MSG.GET and works either way, but the delivery daemon's artifacts
  // service reads every chunk and meta record with a subject-scoped last-by-subject DIRECT.GET, the
  // only object-store read its credential holds (it holds no bare DIRECT.GET and no consumer create,
  // so no body can select another subject). With direct gets off, every fetch fails. The stock object
  // store creates the stream with it on, so a store that has it off was changed by hand.
  if (config.allow_direct !== true) drift.push("allow_direct is not true (the artifacts service reads chunks by last-by-subject direct get)");
  if (config.allow_rollup_hdrs !== true) drift.push("allow_rollup_hdrs is false, expected true (put fails without it)");
  // max_age: SILENT DATA LOSS, measured. With max_age 1s on an otherwise canonical store, a put
  // succeeds and the object is GONE 1.8s later (stream messages back to 0) - while every reference
  // already published to a channel survives forever. That is the dangling-reference wave this design
  // refuses everywhere else, arriving from a config field rather than from GC.
  if (config.max_age !== 0) drift.push(`max_age is ${config.max_age}, expected 0 (a non-zero age silently deletes stored artifacts)`);
  // sealed: cheap to check, and the mechanism is NOT the one it is usually described by. Measured:
  // the broker REFUSES to create a sealed stream at all ("stream configuration for create can not be
  // sealed"), so a sealed store cannot arrive through the create path - only by a later update. That
  // narrows it to a deliberate operator action, which is exactly the drift worth naming.
  if (config.sealed === true) drift.push("the stream is SEALED (writes permanently refused)");
  // The message-count and size limits must stay unbounded, because THE BROKER'S FILE STORE IS
  // SUPPOSED TO BE THE OPERATIVE BOUND. Reproduced: max_msgs=2 accepts setup, the first 1-byte object
  // succeeds (chunk + meta = 2 messages), and the second fails "maximum messages exceeded" with the
  // whole file store free. A hidden limit that refuses artifacts long before the broker is full is
  // loud rather than silent, but still a bound nobody configured deliberately.
  for (const [field, value] of [["max_msgs", config.max_msgs], ["max_msgs_per_subject", config.max_msgs_per_subject],
                                ["max_msg_size", config.max_msg_size]] as const)
    if (value !== -1) drift.push(`${field} is ${value}, expected -1 (the broker's file-store cap is this store's only bound)`);
  if (drift.length)
    throw new Error(
      `artifact store ${stream} has drifted: ${drift.join("; ")} - refusing to adopt a store whose ` +
      `bounds are not the ones this space enforces (delete it, or reconcile it deliberately)`,
    );
}

/** Create the TTL'd buckets that are missing and answer one read of each, taken with the canary subject
 *  as `subjects_filter` so it serves the config check and the canary check of {@link reconcileTtl}. A
 *  bucket this call creates is read again after the create. */
async function ensureTtlBuckets(jsm: JetStreamManager, kvm: Kvm, space: string): Promise<Map<string, StreamInfo>> {
  const reads = new Map<string, StreamInfo>();
  for (const [bucket, ttl, storage] of ttlBuckets(space)) {
    const canary = { subjects_filter: `$KV.${bucket}.${TTL_RECONCILE_CANARY_KEY}` };
    let read = await readStream(jsm, `KV_${bucket}`, canary);
    if (read === undefined) {
      await kvm.create(bucket, { ttl, storage });
      read = await jsm.streams.info(`KV_${bucket}`, canary);
    }
    reads.set(bucket, read);
  }
  return reads;
}

export async function setupSpaceStreams(opts: {
  servers: string;
  space: string;
  /** Trusted space state, not inferred from an existing stream. */
  pluginChannels?: boolean;
  /** Privileged creds for an authed mesh; omit on an open mesh (a bare connection has the rights). */
  creds?: string;
  /** Explicit consent plus exact delete authority for legacy File-backed derived membership. */
  recreateFileMembership?: RecreateFileMembership;
}): Promise<void> {
  if (opts.recreateFileMembership) {
    await recreateMembershipStore({
      servers: opts.servers,
      space: opts.space,
      provisionerCreds: opts.creds,
      recreateCreds: opts.recreateFileMembership.creds,
    });
  }
  const nc = await dialerFor(opts.servers)({ servers: opts.servers, ...standaloneConnectOpts({ creds: opts.creds, /* not yet wired to a recorded transport - see broker-policy/MeshEntry work */ tls: false }) });
  try {
    // SPEC §13.12: the control surface requires nats-server >= 2.12; this runs on every
    // fresh connection, including reconnects.
    requireBrokerFloor(nc);
    const jsm = await jetstreamManager(nc);
    if (opts.pluginChannels && !opts.creds) throw new Error("plugin channel storage requires an authenticated space");
    // The account check above is the one this call makes. The KV and object clients below would each
    // repeat it before their first request, so they are built from a client that does not.
    const js = jetstream(nc, { checkAPI: false });
    const found = await createSpaceStreamsReading(jsm, opts.space, opts.pluginChannels ?? false);
    // An existing CHAT, INBOX, DLV or DM stream keeps the history limit it holds, so the create above
    // skips it. Every other setting of it must still be canonical (SPEC §8), or setup refuses.
    for (const stream of ["chat", "inbox", "dlv", "dm"] as const)
      await readHistoryStreamConfig(jsm, opts.space, stream, found.get(historyLimitStreamName(opts.space, stream)));
    if (opts.pluginChannels) for (const stream of spacePluginStreams(opts.space)) {
      const config = found.get(stream) ?? (await jsm.streams.info(stream)).config;
      validateCanonicalBackupStreamConfig(opts.space, stream, config as unknown as Record<string, unknown>);
    }
    // KV buckets are streams too — pre-create them so agents (denied KV stream-create) can open
    // them. Idempotent. The TTL'd ones come from `ttlBuckets` and ONLY from there, so a new one
    // cannot be created on this path without also being reconciled on the upgrade path; the
    // channel/members/acl registries below are durable config and carry no TTL.
    const kvm = new Kvm(js);
    const ttlReads = await ensureTtlBuckets(jsm, kvm, opts.space);
    // The channel, durable-membership and read-ACL registries are privileged-write durable
    // config without TTL. Agents cannot create them; delivery re-auths against the read-ACL rows.
    for (const definition of spaceRegistryStreamConfigs(opts.space)) await addUnlessSettled(jsm, definition);
    // Derived channel-membership feed (broker CONNZ ∪ members registry): privileged-write (the
    // `membership-rw` cred), admin/observer-read, no TTL (the daemon prunes departed agents). Its
    // one-key-per-agent history and native value-size ceiling bound it without a storage reservation.
    // Pre-created so the scoped writer holds no STREAM.CREATE. A legacy File copy refuses until the
    // host opts into the exact stopped-space delete-and-recreate operation above.
    await ensureMembershipStore(jsm, kvm, opts.space);
    const anycast = anycastStoreDefinition(opts.space);
    await kvm.create(anycast.bucket, anycast.createOptions);
    // The two §13.12 AUTHORITY stores (records + auth): every auth-mode mesh now carries a
    // lifecycle registry — user mode's service re-ensures at its own boot, the STATIC manager's
    // start reconcile re-ensures for pre-existing spaces — and the up-time seed creates
    // them so neither daemon needs first-write stream creation. Create-or-verify, idempotent,
    // drift fails loud.
    await createEndpointStreams(jsm, kvm, opts.space);
    // #286: `kvm.create` above is a no-op on an ALREADY-EXISTING bucket, so a bucket from a cotal that
    // predated these TTLs keeps its old (often unlimited) `max_age` and never expires dead presence /
    // stale leases. Reconcile the three TTL'd buckets' `max_age` here (STREAM.UPDATE), idempotently.
    // Same list as `reconcileSpaceTtls`, from one source: two copies would let a fourth TTL'd bucket
    // be added to the create path and silently miss the upgrade path, which is this defect exactly.
    await Promise.all(
      ttlBuckets(opts.space).map(([bucket, ttl]) => reconcileTtl(jsm, js, `KV_${bucket}`, bucket, ttl, ttlReads.get(bucket))),
    );
    // Artifact Object Store (SPEC section 5): the bytes an `artifact` reference part points at.
    // Create-or-VERIFY, drift fails loud - see ensureArtifactStore for why create alone is not enough.
    await ensureArtifactStore(nc, opts.space);
    // The three artifact index stores beside it (attachments, possession, reservations).
    await ensureArtifactIndexStores(jsm, kvm, opts.space);
  } finally {
    await drainAndClose(nc);
  }
}

/** Purge retained message history for a running space. This intentionally leaves TASK alone:
 *  anycast is queued work, not replay history. */
export async function clearSpaceHistory(opts: {
  servers: string;
  space: string;
  tls?: boolean;
  creds?: string;
  /** User mode: a `purger`-view bearer + the space's sentinel creds (instead of a creds file). */
  bearer?: string;
  sentinelCreds?: string;
  includeDms?: boolean;
}): Promise<ClearSpaceHistoryResult> {
  const nc = await connectOperation(opts.servers, opts);
  try {
    const jsm = await jetstreamManager(nc);
    // A missing stream holds no retained messages. Keep going so a later stream is still purged.
    const purgedOrZero = async (name: string): Promise<number> => {
      try {
        return (await jsm.streams.purge(name)).purged;
      } catch (error) {
        if (!isStreamNotFound(error)) throw error;
        return 0;
      }
    };
    const chat = await purgedOrZero(chatStream(opts.space));
    if (!opts.includeDms) return { chat };
    const dm = await purgedOrZero(dmStream(opts.space));
    return { chat, dm };
  } finally {
    await drainAndClose(nc);
  }
}

/** Purge one fenced plugin's retained posts. The caller must prevent new writers. */
export async function purgePluginHistory(jsm: JetStreamManager, space: string, plugin: string): Promise<number> {
  if (!plugin) throw new Error("expected one literal plugin ID");
  return purgePluginHistoryFilter(jsm, space, pluginChannelFilter(space, plugin));
}

async function purgePluginHistoryFilter(jsm: JetStreamManager, space: string, filter: string): Promise<number> {
  const stream = pluginChannelStream(space);
  const { config } = await jsm.streams.info(stream);
  validateCanonicalBackupStreamConfig(space, stream, config as unknown as Record<string, unknown>);
  const reply = await jsm.streams.purge(stream, { filter });
  if (reply.success !== true || !Number.isSafeInteger(reply.purged) || reply.purged < 0)
    throw new Error(`unconfirmed plugin history purge on ${stream}`);
  return reply.purged;
}

/** Which display label clearing of a user-auth purge ran before a removal failed. Only the clearing
 *  before the removals can have run when a removal fails: the one after them follows both. */
export type LabelClearingRan = "before-removal";
const LABELS_CLEARED_BEFORE = "Display labels: cleared before the removal; the clearing after it did not run.";

/** {@link clearChannel} purged the channel's history but did not remove its registry entry: the
 *  registry read or delete was refused or failed, so the channel may still be listed. `purged` is
 *  the count the purge already removed, and `cause` is the registry step's error. When the labels were
 *  cleared first the message is the whole outcome the command line, the console and the dashboard print. */
export class ChannelRegistryRemovalFailed extends Error {
  readonly channel: string;
  readonly purged: number;
  constructor(channel: string, purged: number, cause: unknown, readonly labelsCleared?: LabelClearingRan) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    super(labelsCleared ? `${LABELS_CLEARED_BEFORE} History: ${purged} retained messages purged. Channel metadata removal was not confirmed: ${reason}`
      : `purged ${purged} message(s) from #${channel}, but its registry entry was not removed: ${reason}`, { cause });
    this.channel = channel;
    this.purged = purged;
  }
}

export class ChannelHistoryRemovalFailed extends Error {
  readonly labelsCleared: LabelClearingRan = "before-removal";
  constructor(cause: unknown) {
    super(`${LABELS_CLEARED_BEFORE} History removal was not confirmed. Channel metadata was not removed.`, { cause });
  }
}

/** The history and registry steps finished, but the display label fence was not confirmed. */
export class ChannelLabelCleanupUnconfirmed extends Error {
  constructor(readonly channel: string, readonly purged: number, readonly removed: boolean, cause: unknown,
    message = `The purge reported ${purged} messages removed, but display label cleanup was not confirmed.`, readonly readback?: string,
    readonly labelStore?: "lost") {
    super(message, { cause });
  }
}

/** The required label store could not be checked before the purge. */
export class ChannelLabelStoreUnavailable extends Error {
  constructor(cause: unknown, channel?: string) {
    super(channel === undefined ? "The display label store could not be checked. Nothing was removed."
      : `The display label record for #${channel} could not be read. Nothing was removed.`, { cause });
  }
}

/** A supplied credentials file with no signing material cannot clear a display label store, so the purge was refused. */
export class ChannelLabelStoreRefused extends Error {
  constructor(readonly reason: "store-exists" | "cannot-check", message: string, cause?: unknown) {
    super(`${message} Nothing was removed.`, { cause });
  }
}

async function requireNoLabelStore(jsm: JetStreamManager, space: string): Promise<"absent"> {
  const exists = await jsm.streams.info(displayLabelStream(space)).then(() => true, (error: unknown) => {
    if (isStreamNotFound(error)) return false;
    if (isPublishPermissionDenied(error))
      throw new ChannelLabelStoreRefused("cannot-check", "This credential cannot check the display label store. Mint a new channel-purger credential.", error);
    throw new ChannelLabelStoreUnavailable(error);
  });
  if (exists) throw new ChannelLabelStoreRefused("store-exists", "This space has a display label store, so a credentials file alone cannot purge this channel. Delete the channel signed in, or on a space with no Auth service run the purge with the space's signing material.");
  return "absent";
}

/** Delete one channel and its content: purge every retained message on the channel (across
 *  all senders, via the `*` sender slot) from the chat stream, then drop the channel's
 *  registry config so it stops surfacing as an empty channel. Needs PURGE rights and the
 *  registry key delete: pass a `channel-purger` cred; a bare connection (open mode) has them by default.
 *  Throws on a wildcard channel (a subtree is not a deletable channel). A missing chat stream
 *  has no retained messages, so the purge count is 0 and the registry entry is still removed.
 *  A missing channel registry bucket/key is a no-op. Any other
 *  failure of the registry step throws {@link ChannelRegistryRemovalFailed}, because the purge has
 *  already happened. `removed` says whether this call deleted the channel's registry entry.
 *  The Auth service fences a user-auth channel's labels before either deletion and again after both. */
export async function clearChannel(opts: {
  servers: string;
  space: string;
  tls?: boolean;
  channel: string;
  /** Trusted space state; the legacy chat path is unchanged when plugin channels are off. */
  pluginChannels?: boolean;
  creds?: string;
  /** User mode: a `channel-purger`-view bearer + the space's sentinel creds (instead of a creds file). */
  bearer?: string;
  sentinelCreds?: string;
  /** The signed-in session that discovers whether the Auth service can issue a purge caller. Required on a user-auth space. */
  labelDiscoveryBearer?: string;
  /** Separate direct label-store credential minted from the static space's local trust. */
  staticLabelCreds?: string;
  /** Discovery found no card or history. Avoid creating a fence if all three stores are empty. */
  absentFromDiscovery?: boolean;
}): Promise<{ channel: string; purged: number; removed: boolean; displayLabels: "cleared" | "not-present" | "checked" | "restored-empty" }> {
  if (!isConcreteChannel(assertValidChannel(opts.channel)))
    throw new Error(`"${opts.channel}" is a wildcard, not a deletable channel`);
  const route = opts.pluginChannels ? channelRoute(opts.space, "*", "*", opts.channel, "isolated") : undefined;
  const principal = opts.bearer && decodeBearerPrincipal(opts.bearer);
  const userConnId = principal ? userInboxConnId(principal.owner, principal.actor) : undefined;
  // A chat purger cannot remove a plugin post. The projection can veto the chat path,
  // never select a privileged plugin purge. Keep the check and purge on one connection.
  const checkChat = !opts.pluginChannels && !!(opts.creds || opts.bearer) && isRoutedPluginChannel(true, opts.channel);
  const nc = await connectOperation(opts.servers, { ...opts, userConnId }, checkChat ? { reconnect: false } : undefined);
  let staticLabels: NatsConnection | undefined;
  try {
    let epoch: number | undefined;
    const confirmChatRoute = async () => {
      const route = await readPluginChannelRouteProjection(nc, opts.space).catch((cause: unknown) => {
        throw Object.assign(new Error("The channel registry routing projection could not be verified.", { cause }), { code: "CHANNEL_PURGE_ROUTE_UNAVAILABLE" });
      });
      if (route.enabled)
        throw Object.assign(new Error("The channel registry routes this thread to isolated plugin history. A chat purge cannot remove it."), { code: "CHANNEL_PURGE_UNSUPPORTED" });
      if (epoch !== undefined && route.epoch !== epoch)
        throw Object.assign(new Error("The channel routing epoch changed during the purge."), { code: "CHANNEL_PURGE_ROUTE_UNAVAILABLE" });
      epoch = route.epoch;
    };
    if (checkChat) await confirmChatRoute();
    const jsm = await jetstreamManager(nc);
    if (route?.rail.kind === PLUGIN_CHANNEL_ROOT) {
      const purged = await purgePluginHistoryFilter(jsm, opts.space, route.subject);
      // Plugin names are not stored in the ordinary registry. Leave any legacy card untouched.
      return { channel: opts.channel, purged, removed: false, displayLabels: "not-present" };
    }
    const servicePurge = opts.bearer !== undefined && userConnId !== undefined;
    if (!servicePurge && opts.staticLabelCreds) staticLabels = await connectOperation(opts.servers, { ...opts, creds: opts.staticLabelCreds });
    const labelConn = staticLabels ?? nc;
    const labels = opts.bearer !== undefined && userConnId !== undefined
      ? await purgeDisplayLabelsOnAuth(nc, { ...opts, bearer: opts.bearer }, userConnId).catch(error => {
          if (error instanceof ChannelLabelPurgeError && error.code === "not-found" && !opts.absentFromDiscovery) return "absent" as const;
          throw error;
        })
      : opts.creds !== undefined && !opts.staticLabelCreds ? await requireNoLabelStore(jsm, opts.space)
      : await preflightDisplayLabelPurge(labelConn, opts.space, opts.channel).catch(error => {
          if (!(error instanceof EpEnvelopeError)) throw new ChannelLabelStoreUnavailable(error);
          throw new ChannelLabelPurgeError("not-executed", error.code, error.message, error);
        });
    // A missing chat stream holds no retained messages. The registry entry is still removed.
    let purged = 0;
    try {
      if (checkChat) await confirmChatRoute();
      const reply = await jsm.streams.purge(chatStream(opts.space), {
        filter: chatSubject(opts.space, "*", "*", opts.channel),
      });
      if (reply.success !== true || !Number.isSafeInteger(reply.purged) || reply.purged < 0)
        throw new Error(`unconfirmed history purge on ${chatStream(opts.space)}`);
      purged = reply.purged;
    } catch (error) {
      if (!isStreamNotFound(error)) throw labels === "cleared" ? new ChannelHistoryRemovalFailed(error) : error;
    }
    let removed = false;
    try {
      const registry = await new Kvm(nc).open(channelBucket(opts.space));
      if ((await registry.get(opts.channel))?.operation === "PUT") {
        if (checkChat) await confirmChatRoute();
        await registry.delete(opts.channel);
        removed = true;
      }
    } catch (e) {
      // Only a missing registry bucket is a no-op; a refused or failed read or delete leaves the
      // channel listed, so it must not read as a removal that found nothing to remove.
      if (!isStreamNotFound(e)) throw new ChannelRegistryRemovalFailed(opts.channel, purged, e, labels === "cleared" ? "before-removal" : undefined);
    }
    if (labels === "lost")
      throw new ChannelLabelCleanupUnconfirmed(opts.channel, purged, removed, undefined,
        "History and any saved channel metadata were removed. The display labels could not be read because the broker reports lost messages in the label store, and they were not cleared.", undefined, "lost");
    // Without an Auth service, no label edits can be admitted during the purge.
    const existingOnly = purged === 0 && !removed && (opts.absentFromDiscovery === true || !servicePurge);
    if (checkChat && (labels === "writable" || (labels === "cleared" && !existingOnly && servicePurge))) {
      await confirmChatRoute().catch(error => { throw new ChannelLabelCleanupUnconfirmed(opts.channel, purged, removed, error); });
    }
    // An edit admitted between the first fence and the deletions can still commit. Nothing was there to
    // edit when discovery found no card and no history, so that purge has no window to close.
    if (labels === "cleared" && !existingOnly && servicePurge)
      await purgeDisplayLabelsOnAuth(nc, { ...opts, bearer: opts.bearer! }, userConnId!).catch(error => {
        throw new ChannelLabelCleanupUnconfirmed(opts.channel, purged, removed, error,
          "History and any saved channel metadata were removed. The final display label clearing was not confirmed.", labelReadback(opts.space, opts.channel));
      });
    if (labels === "restored-empty") return { channel: opts.channel, purged, removed, displayLabels: labels };
    if (labels === "cleared") return { channel: opts.channel, purged, removed, displayLabels: labels };
    if (labels === "absent") return { channel: opts.channel, purged, removed, displayLabels: "not-present" };
    const displayLabels = await (async () => {
      const store = await openDisplayLabelBucket(labelConn, opts.space, false);
      const wrote = await clearDisplayLabels(store, opts.space, opts.channel, existingOnly);
      return wrote ? "cleared" as const : "checked" as const;
    })().catch(error => { throw new ChannelLabelCleanupUnconfirmed(opts.channel, purged, removed, error); });
    return { channel: opts.channel, purged, removed, displayLabels };
  } finally {
    try { if (staticLabels) await drainAndClose(staticLabels); }
    finally { await drainAndClose(nc); }
  }
}
