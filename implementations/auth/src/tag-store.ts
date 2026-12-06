import { AUTHORITY_STORE_IMMUTABLE_FLAGS, assertStoreShape, isCasLoss, parseAgentUid, token } from "@cotal-ai/core";
import { DiscardPolicy, RetentionPolicy, StorageType, jetstreamManager, type JetStreamManager, type StreamInfo } from "@nats-io/jetstream";
import { Kvm, type KV } from "@nats-io/kv";
import { headers, type NatsConnection } from "@nats-io/transport-node";
import { decodeTagHead, MAX_TAGS_PER_OWNER, type TagHead } from "./tag-store-head.js";
import {
  parseTag, parseTagObjectKey, parseTagOwner, parseTagWriter, positiveInteger, sameTagObject, sameTagOwner,
  type TagAssignment, type TagAuditEntry, type VerifiedRetiredTagWriter, type VerifiedTagObject, type VerifiedTagOwner, type VerifiedTagWriter,
} from "./tag-store-records.js";

const HEAD_KEY = "head.v1";
const encoder = new TextEncoder();
const storeShape = {
  ...AUTHORITY_STORE_IMMUTABLE_FLAGS,
  allow_direct: false,
  storage: StorageType.File,
  retention: RetentionPolicy.Limits,
  discard: DiscardPolicy.New,
  max_age: 0,
  max_msgs: -1,
  max_bytes: -1,
  max_msgs_per_subject: -1,
};

declare const storeBrand: unique symbol;
export type TagStore = { readonly [storeBrand]: true };
type BoundStore = { nc: NatsConnection; jsm: JetStreamManager; kv: KV; stream: string; subject: string; maxMessageSize: number };
const bindings = new WeakMap<TagStore, BoundStore>();

export type TagWrite = {
  op: "add" | "remove" | "set";
  object: VerifiedTagObject;
  owner: VerifiedTagOwner;
  writer: VerifiedTagWriter;
  tag: string;
  at: number;
  operationRef: string;
  expectedRevision: number;
  /** Authority proof that this exact permanent writer ID was retired at the decision cut. */
  retiredWriter?: VerifiedRetiredTagWriter;
};

export type TagWriteResult =
  | { status: "stored" | "unchanged"; revision: number; assignment: TagAssignment | null; removed: TagAssignment[] }
  | { status: "refused"; reason: "stale-revision" | "tag-owner-quota" | "tag-store-capacity" | "tag-store-sequence-exhausted"; revision: number }
  | { status: "cas-lost" }
  | { status: "unknown"; operationRef: string; previousKvRevision: number };

function bucketName(space: string): string {
  if (!space || space !== token(space)) throw new Error("tag-store-space: expected a canonical space token");
  return `cotal_tags_${space}`;
}

function requireBinding(store: TagStore): BoundStore {
  const binding = bindings.get(store);
  if (!binding) throw new Error("tag-store-binding: expected a bound tag store");
  return binding;
}

function verifyConfig(info: StreamInfo, stream: string, subject: string): number {
  const cfg = info.config;
  assertStoreShape(cfg as unknown as Record<string, unknown>, storeShape, stream, "private tag store");
  if (cfg.name !== stream || cfg.subjects?.length !== 1 || cfg.subjects[0] !== subject || cfg.mirror || cfg.sources?.length
    || cfg.subject_transform || cfg.republish || cfg.sealed || cfg.no_ack || cfg.allow_msg_ttl || cfg.allow_msg_schedules || cfg.allow_msg_counter
    || cfg.allow_atomic || cfg.allow_batched || !positiveInteger(cfg.max_msg_size))
    throw new Error("tag-store-config: expected a dedicated append-only KV subject and an explicit message size limit");
  return cfg.max_msg_size;
}

/** Explicit first-use provisioning; an existing head or deletion marker wins the create-only CAS. */
export async function initializeTagStore(nc: NatsConnection, space: string, maxMessageSize: number): Promise<void> {
  if (!positiveInteger(maxMessageSize)) throw new Error("tag-store-config: expected a positive broker message size limit");
  const bucket = bucketName(space), stream = `KV_${bucket}`, subject = `$KV.${bucket}.${HEAD_KEY}`;
  const jsm = await jetstreamManager(nc);
  const info = await jsm.streams.add({ ...storeShape, name: stream, subjects: [subject], max_msg_size: maxMessageSize });
  verifyConfig(info, stream, subject);
  const kv = await new Kvm(nc).open(bucket, { allow_direct: false });
  const head: TagHead = { v: 1, revision: 0, auditSeq: 0, assignments: [], change: null };
  const body = encoder.encode(JSON.stringify(head));
  if (!fits(nc, maxMessageSize, subject, body, 0)) throw new Error("tag-store-capacity: initial head would not fit");
  await kv.put(HEAD_KEY, body, { previousSeq: 0 });
}

/** Bind only through the trusted account connection. This does not provision or repair a missing head. */
export async function openTagStore(nc: NatsConnection, space: string): Promise<TagStore> {
  const bucket = bucketName(space), stream = `KV_${bucket}`, subject = `$KV.${bucket}.${HEAD_KEY}`;
  const jsm = await jetstreamManager(nc);
  const maxMessageSize = verifyConfig(await jsm.streams.info(stream), stream, subject);
  const kv = await new Kvm(nc).open(bucket, { allow_direct: false });
  const bound = { nc, jsm, kv, stream, subject, maxMessageSize };
  await readHead(bound);
  const store = {} as TagStore;
  bindings.set(store, bound);
  return store;
}

async function readHead({ jsm, stream, subject }: BoundStore): Promise<{ head: TagHead; kvRevision: number }> {
  let message;
  try { message = await jsm.streams.getMessage(stream, { last_by_subj: subject }); }
  catch (cause) { throw new Error("tag-store-head-unavailable: leader could not read the tag head", { cause }); }
  if (!message || message.subject !== subject || !positiveInteger(message.seq) || message.header?.get("KV-Operation"))
    throw new Error("tag-store-invalid-head: wrong subject, missing revision, or KV operation marker");
  return { head: decodeTagHead(message.data), kvRevision: message.seq };
}

export async function readObjectTags(store: TagStore, verifiedObject: VerifiedTagObject): Promise<{ revision: number; assignments: TagAssignment[] }> {
  const object = parseTagObjectKey(verifiedObject);
  const { head } = await readHead(requireBinding(store));
  return { revision: head.revision, assignments: head.assignments.filter(assignment => sameTagObject(assignment.object, object)) };
}

const base64Size = (length: number) => 4 * Math.ceil(length / 3);

/** Size the publish and the leader's base64-encoded readback. The reply envelope uses the longest
 * supported sequence/time encodings; the argument to KV is the very body measured here. */
function fits(nc: NatsConnection, maxMessageSize: number, subject: string, body: Uint8Array, previous: number): boolean {
  const maxPayload = nc.info?.max_payload;
  if (!positiveInteger(maxPayload)) throw new Error("tag-store-payload-limit: broker max_payload is unavailable");
  const h = headers();
  h.set("Nats-Expected-Last-Subject-Sequence", String(previous));
  const headerSize = Buffer.byteLength(h.toString());
  const replyEnvelope = JSON.stringify({ type: "io.nats.jetstream.api.v1.stream_msg_get_response", message: {
    subject, seq: Number.MAX_SAFE_INTEGER, data: "", time: "2000-01-01T00:00:00.000000000Z", hdrs: "",
  } });
  const replySize = Buffer.byteLength(replyEnvelope) + base64Size(body.byteLength) + base64Size(headerSize);
  return body.byteLength + headerSize <= Math.min(maxPayload, maxMessageSize) && replySize <= maxPayload;
}

function prepareWrite(input: TagWrite) {
  const { op, expectedRevision, at, operationRef } = input;
  if (op !== "add" && op !== "remove" && op !== "set") throw new Error("tag-operation: expected add, remove or set");
  if (expectedRevision !== 0 && !positiveInteger(expectedRevision)) throw new Error("tag-revision: expected a nonnegative safe integer");
  if (!positiveInteger(at)) throw new Error("tag-time: expected positive Unix milliseconds");
  if (typeof operationRef !== "string") throw new Error("tag-operation-reference: expected an opaque string");
  const tag = parseTag(input.tag), object = parseTagObjectKey(input.object);
  const owner = parseTagOwner(input.owner), writer = parseTagWriter(input.writer);
  if (op !== "remove" && writer.kind === "person" && !sameTagOwner(owner, writer.id))
    throw new Error("tag-owner: the person writer must own the assignment");
  const categoryEnd = tag.indexOf(":");
  if (op === "set" && categoryEnd === -1) throw new Error("tag-set-requires-value: expected category:value");
  const retiredWriter = input.retiredWriter === undefined ? undefined : parseAgentUid(input.retiredWriter);
  if (writer.kind === "agent" && writer.agentUid === retiredWriter) throw new Error("tag-writer: a retired writer cannot be the live writer");
  return { op, expectedRevision, at, operationRef, tag, object, owner, writer, categoryEnd, retiredWriter };
}

function propose(head: TagHead, input: ReturnType<typeof prepareWrite>) {
  const { op, tag, object, owner, writer, at, retiredWriter, categoryEnd } = input;
  const owned = head.assignments.filter(a => sameTagObject(a.object, object) && sameTagOwner(a.writerOwner, owner));
  const existing = owned.find(a => a.tag === tag);
  const replace = existing?.addedBy.kind === "agent" && existing.addedBy.agentUid === retiredWriter;
  const desired: TagAssignment | null = op === "remove" ? null : existing && !replace ? existing : {
    v: 1, object, tag, writerOwner: owner, addedBy: writer, addedAt: existing?.addedAt ?? at,
  };
  const category = tag.slice(0, categoryEnd + 1);
  const removed = owned.filter(a => op === "remove" ? a === existing : op === "set" && a !== existing && a.tag.startsWith(category));
  return { desired, removed, existing, ownerCount: owned.length - removed.length + (desired !== null && !existing ? 1 : 0) };
}

function nextHead(head: TagHead, input: ReturnType<typeof prepareWrite>, plan: ReturnType<typeof propose>): TagHead {
  const { desired, removed, existing } = plan;
  const writer = input.writer, at = input.at;
  let auditSeq = head.auditSeq;
  const entries: TagAuditEntry[] = removed.map(before => ({ v: 1, seq: ++auditSeq, op: "remove", writer, at, before, after: null }));
  if (desired !== null && desired !== existing)
    entries.push({ v: 1, seq: ++auditSeq, op: "write", writer, at, before: existing ?? null, after: desired });
  const removedSet = new Set(removed);
  const assignments = head.assignments.filter(a => !removedSet.has(a)).map(a => a === existing && desired !== null ? desired : a);
  if (desired !== null && !existing) assignments.push(desired);
  return { v: 1, revision: head.revision + 1, auditSeq, assignments, change: { operationRef: input.operationRef, entries } };
}

/** One pinned attempt. A physical CAS loss requires a fresh decision; after an unknown outcome,
 * reconcile the retained change by reference and predecessor. A caller must use an occurrence-
 * unique reference and must not retry an uncertain publish. */
export async function writeTag(store: TagStore, request: TagWrite): Promise<TagWriteResult> {
  const input = prepareWrite(request);
  const bound = requireBinding(store);
  const { head, kvRevision } = await readHead(bound);
  if (head.revision !== input.expectedRevision) return { status: "refused", reason: "stale-revision", revision: head.revision };
  const plan = propose(head, input);
  const { desired, removed, existing, ownerCount } = plan;
  if (!removed.length && (desired === null || desired === existing))
    return { status: "unchanged", revision: head.revision, assignment: desired, removed };
  if (ownerCount > MAX_TAGS_PER_OWNER) return { status: "refused", reason: "tag-owner-quota", revision: head.revision };
  const next = nextHead(head, input, plan);
  if (!positiveInteger(next.revision) || !positiveInteger(next.auditSeq))
    return { status: "refused", reason: "tag-store-sequence-exhausted", revision: head.revision };
  const body = encoder.encode(JSON.stringify(next));
  if (!fits(bound.nc, bound.maxMessageSize, bound.subject, body, kvRevision))
    return { status: "refused", reason: "tag-store-capacity", revision: head.revision };
  const unknown: TagWriteResult = { status: "unknown", operationRef: input.operationRef, previousKvRevision: kvRevision };
  try {
    const revision = await bound.kv.update(HEAD_KEY, body, kvRevision);
    if (!positiveInteger(revision) || revision <= kvRevision) return unknown;
  } catch (error) {
    return isCasLoss(error) ? { status: "cas-lost" } : unknown;
  }
  return { status: "stored", revision: next.revision, assignment: desired, removed };
}
