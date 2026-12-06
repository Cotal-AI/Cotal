import { randomUUID } from "node:crypto";
import { AUTHORITY_STORE_IMMUTABLE_FLAGS, assertStoreShape, observeBrokerConnectionIdentity, token } from "@cotal-ai/core";
import {
  DiscardPolicy, JetStreamApiCodes, PersistMode, PubHeaders, RetentionPolicy, StorageType, jetstreamManager,
  type JetStreamManager, type MsgRequest, type StoredMsg, type StreamInfo,
} from "@nats-io/jetstream";
import { headers, type NatsConnection } from "@nats-io/transport-node";
import { decodeTagHead, type TagHead } from "./tag-store-head.js";
import { positiveInteger } from "./tag-store-records.js";

const storeShape = {
  ...AUTHORITY_STORE_IMMUTABLE_FLAGS,
  allow_direct: false,
  storage: StorageType.File,
  retention: RetentionPolicy.Limits,
  discard: DiscardPolicy.New,
  num_replicas: 1,
  max_age: 0,
  max_msgs: -1,
  max_bytes: -1,
  max_msgs_per_subject: -1,
};
const incarnationKey = "cotal.tag_store.incarnation";
export const tagEncoder = new TextEncoder();
export const isTagAttemptId = (id: unknown): id is string => typeof id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id);

type BrokerIdentity = { user: string; account: string };
declare const firstProvisioning: unique symbol;
export type VerifiedFirstTagProvisioning = BrokerIdentity & { readonly [firstProvisioning]: true };
export type TagStorePin = Readonly<{ account: string; stream: string; created: string; incarnation: string }>;
export type BoundTagStore = {
  nc: NatsConnection; jsm: JetStreamManager; pin: TagStorePin; subject: string;
  connection: ReturnType<typeof connectionLimits>; maxMessageSize: number;
};
export type TagHeadMessage = { message: StoredMsg; head: TagHead; attemptId: string };

function coordinates(space: string) {
  if (!space || space !== token(space)) throw new Error("tag-store-space: expected a canonical space token");
  const bucket = `cotal_tags_${space}`;
  return { stream: `KV_${bucket}`, subject: `$KV.${bucket}.head.v1` };
}

function connectionLimits(nc: NatsConnection) {
  const info = nc.info;
  if (nc.isClosed() || nc.isDraining() || !info?.server_id || !positiveInteger(info.client_id) || !positiveInteger(info.max_payload))
    throw new Error("tag-store-payload-limit: unavailable broker session or max_payload");
  if (info.cluster || info.connect_urls?.length || info.headers !== true)
    throw new Error("tag-store-placement: expected one standalone broker with header support");
  return { server: info.server_id, client: info.client_id, maxPayload: info.max_payload };
}

export function assertTagConnection(bound: BoundTagStore): void {
  const live = connectionLimits(bound.nc);
  if (live.server !== bound.connection.server || live.client !== bound.connection.client || live.maxPayload !== bound.connection.maxPayload)
    throw new Error("tag-store-connection-changed: reopen against the original pin");
}

function verifyConfig(info: StreamInfo, stream: string, subject: string): number {
  const cfg = info.config;
  assertStoreShape(cfg as unknown as Record<string, unknown>, storeShape, stream, "private tag store");
  if (cfg.name !== stream || cfg.subjects?.length !== 1 || cfg.subjects[0] !== subject || cfg.mirror || cfg.sources?.length
    || cfg.subject_transform || cfg.republish || cfg.sealed || cfg.no_ack || cfg.allow_msg_ttl || cfg.allow_msg_schedules || cfg.allow_msg_counter
    || cfg.allow_atomic || cfg.allow_batched || (cfg.first_seq && cfg.first_seq !== 1)
    || (cfg.persist_mode && cfg.persist_mode !== PersistMode.Default) || !positiveInteger(cfg.max_msg_size))
    throw new Error("tag-store-config: expected a dedicated append-only subject and an explicit message size limit");
  return cfg.max_msg_size;
}

async function observeConnection(nc: NatsConnection, identity: BrokerIdentity) {
  const connection = connectionLimits(nc);
  const observed = await observeBrokerConnectionIdentity(nc, identity);
  if (observed.state !== "matched" || connectionLimits(nc).client !== connection.client)
    throw new Error("tag-store-account: cannot prove the connection account and user");
  return connection;
}

export async function assertTagPlacement(bound: BoundTagStore): Promise<void> {
  assertTagConnection(bound);
  const { pin, jsm, subject } = bound;
  let info: StreamInfo;
  try { info = await jsm.streams.info(pin.stream); }
  catch (cause) { throw new Error("tag-store-incarnation: pinned stream unavailable", { cause }); }
  assertTagConnection(bound);
  if (info.created !== pin.created || info.config.metadata?.[incarnationKey] !== pin.incarnation)
    throw new Error("tag-store-incarnation: replacement of the pinned stream");
  if (verifyConfig(info, pin.stream, subject) !== bound.maxMessageSize)
    throw new Error("tag-store-config-changed: reopen against the original pin");
}

export function tagAppendHeaders(stream: string, attemptId: string, seq: number, previousId?: string) {
  const h = headers();
  h.set(PubHeaders.ExpectedStreamHdr, stream);
  h.set(PubHeaders.ExpectedLastSubjectSequenceHdr, String(seq));
  if (previousId !== undefined) h.set(PubHeaders.ExpectedLastMsgIdHdr, previousId);
  h.set(PubHeaders.MsgIdHdr, attemptId);
  return h;
}

export function isTagSuccessor(bound: BoundTagStore, predecessor: TagHeadMessage, successor: TagHeadMessage): boolean {
  const { message, head, attemptId } = successor;
  const previous = predecessor.message;
  if (message.seq !== previous.seq + 1 || attemptId === predecessor.attemptId
    || message.header?.get(PubHeaders.ExpectedStreamHdr) !== bound.pin.stream
    || message.header?.get(PubHeaders.ExpectedLastSubjectSequenceHdr) !== String(previous.seq)
    || message.header?.get(PubHeaders.ExpectedLastMsgIdHdr) !== predecessor.attemptId) return false;
  if (head.revision === predecessor.head.revision) return message.data.length === previous.data.length && Buffer.from(message.data).equals(previous.data);
  return head.revision === predecessor.head.revision + 1 && head.change !== null
    && head.auditSeq === predecessor.head.auditSeq + head.change.entries.length;
}

const base64Size = (length: number) => 4 * Math.ceil(length / 3);

export function tagAppendFits(bound: BoundTagStore, body: Uint8Array, h: ReturnType<typeof headers>): boolean {
  const { maxMessageSize, subject, connection: { maxPayload } } = bound;
  const headerSize = Buffer.byteLength(h.toString());
  const envelope = JSON.stringify({ type: "io.nats.jetstream.api.v1.stream_msg_get_response", message: {
    subject, seq: Number.MAX_SAFE_INTEGER, data: "", time: "2000-01-01T00:00:00.000000000Z", hdrs: "",
  } });
  const replySize = Buffer.byteLength(envelope) + base64Size(body.byteLength) + base64Size(headerSize);
  return body.byteLength + headerSize <= Math.min(maxPayload, maxMessageSize) && replySize <= maxPayload;
}

/** The trusted provisioner calls this only for proved first use and retains the returned pin. */
export async function initializeTagStore(nc: NatsConnection, space: string, maxMessageSize: number, identity: VerifiedFirstTagProvisioning): Promise<TagStorePin> {
  if (!positiveInteger(maxMessageSize)) throw new Error("tag-store-config: expected a positive broker message size limit");
  const { stream, subject } = coordinates(space);
  const connection = await observeConnection(nc, identity);
  const jsm = await jetstreamManager(nc);
  const existing = await jsm.streams.info(stream).catch(error => {
    if (error?.code === JetStreamApiCodes.StreamNotFound) return null;
    throw error;
  });
  if (existing !== null) throw new Error("tag-store-already-provisioned: an existing stream must never be initialized");
  const incarnation = randomUUID();
  const info = await jsm.streams.add({ ...storeShape, name: stream, subjects: [subject], max_msg_size: maxMessageSize,
    metadata: { [incarnationKey]: incarnation } });
  if (!info.created || info.config.metadata?.[incarnationKey] !== incarnation || info.state.messages !== 0 || info.state.last_seq !== 0)
    throw new Error("tag-store-incarnation: create did not establish a fresh empty stream");
  const pin = Object.freeze({ account: identity.account, stream, created: info.created, incarnation });
  const bound = { nc, jsm, pin, subject, maxMessageSize: verifyConfig(info, stream, subject), connection };
  const head: TagHead = { v: 2, revision: 0, auditSeq: 0, assignments: [], change: null };
  const body = tagEncoder.encode(JSON.stringify(head)), h = tagAppendHeaders(stream, incarnation, 0);
  if (!tagAppendFits(bound, body, h)) throw new Error("tag-store-capacity: initial head would not fit");
  await assertTagPlacement(bound);
  const ack = await jsm.jetstream().publish(subject, body, { headers: h, retries: 1 });
  if (ack.duplicate || ack.stream !== stream || ack.seq !== 1) throw new Error("tag-store-incarnation: initial append not proved");
  await assertTagPlacement(bound);
  return pin;
}

export async function bindTagStore(nc: NatsConnection, space: string, pin: TagStorePin, identity: BrokerIdentity): Promise<BoundTagStore> {
  const { stream, subject } = coordinates(space);
  if (pin?.stream !== stream || pin.account !== identity?.account || !pin.created || !isTagAttemptId(pin.incarnation))
    throw new Error("tag-store-incarnation: expected a trusted account and stream pin");
  const connection = await observeConnection(nc, identity);
  const jsm = await jetstreamManager(nc);
  const info = await jsm.streams.info(stream).catch(cause => { throw new Error("tag-store-incarnation: pinned stream unavailable", { cause }); });
  if (info.created !== pin.created || info.config.metadata?.[incarnationKey] !== pin.incarnation)
    throw new Error("tag-store-incarnation: replacement of the pinned stream");
  const bound = { nc, jsm, pin: { ...pin }, subject, maxMessageSize: verifyConfig(info, stream, subject), connection };
  const genesis = await readTagMessage(bound, { seq: 1 });
  if (!genesis || genesis.message.seq !== 1 || genesis.head.revision !== 0 || genesis.attemptId !== pin.incarnation)
    throw new Error("tag-store-incarnation: missing or mismatched first head");
  await readTagHead(bound);
  await assertTagPlacement(bound);
  return bound;
}

export async function readTagMessage(bound: BoundTagStore, query: MsgRequest): Promise<TagHeadMessage | null> {
  const message = await bound.jsm.streams.getMessage(bound.pin.stream, query);
  if (message === null) return null;
  const attemptId = message.header?.get(PubHeaders.MsgIdHdr);
  if (message.subject !== bound.subject || !positiveInteger(message.seq) || !isTagAttemptId(attemptId) || message.header?.get("KV-Operation"))
    throw new Error("tag-store-invalid-head: wrong subject, revision, attempt ID or KV operation marker");
  return { message, head: decodeTagHead(message.data), attemptId };
}

export async function readTagHead(bound: BoundTagStore): Promise<TagHeadMessage> {
  let current: TagHeadMessage | null;
  try { current = await readTagMessage(bound, { last_by_subj: bound.subject }); }
  catch (cause) {
    if (cause instanceof Error && cause.message.startsWith("tag-store-invalid-head:")) throw cause;
    throw new Error("tag-store-head-unavailable: leader could not read the tag head", { cause });
  }
  if (!current) throw new Error("tag-store-head-unavailable: leader could not read the tag head");
  return current;
}
