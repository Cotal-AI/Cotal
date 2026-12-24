import { isDeepStrictEqual } from "node:util";
import { DiscardPolicy, PersistMode, PubHeaders, RetentionPolicy, StorageType, type JetStreamManager, type StreamInfo } from "@nats-io/jetstream";
import { headers } from "@nats-io/transport-node";
import { auditCreated, isPersonId, recordedTagActor, type Registration, type RegistrationAudit } from "./channel-tag-store.js";
import type { TagSave } from "./channel-tag-save-records.js";
import { closedFields, positiveInteger } from "./tag-store-records.js";
import { isTagAttemptId } from "./tag-store-broker.js";
import { logDigest } from "./channel-tag-log-records.js";

const incarnationMetadata = "cotal_tag_incarnation";
export type AuditArchiveLimits = Readonly<{ maxBytes: number; maxMessageSize: number }>;
export type AuditSave = Readonly<{ attempt: string; position: number; id: string; digest: string }>;
export type TagAuditRecord = Readonly<{ v: 1; previous: string; save: AuditSave; audit: TagSave["audit"] }>;

export function auditCoordinates(space: string) {
  const bucket = `cotal_tag_audit_${space}`;
  return { stream: `KV_${bucket}`, prefix: `$KV.${bucket}.` };
}

function finite(value: number) { return Number.isSafeInteger(value) && value > 0; }
function archiveConfig(space: string, incarnation: string, limits: AuditArchiveLimits) {
  const { stream, prefix } = auditCoordinates(space);
  return { name: stream, subjects: [`${prefix}*`], storage: StorageType.File, retention: RetentionPolicy.Limits, discard: DiscardPolicy.New,
    max_msgs: -1, max_bytes: limits.maxBytes, max_msg_size: limits.maxMessageSize, max_msgs_per_subject: 1, max_age: 0,
    discard_new_per_subject: true, deny_delete: true, deny_purge: true, allow_rollup_hdrs: false, allow_direct: false, num_replicas: 1,
    metadata: { [incarnationMetadata]: incarnation } };
}

function normalizeAuditCreated(value: string) {
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?Z$/.exec(value);
  if (!match) return undefined;
  const normalized = `${match[1]}.${(match[2] ?? "").padEnd(9, "0")}Z`;
  return auditCreated(normalized) ? normalized : undefined;
}

/** Same fixed width as the broker value, used only before the archive exists. */
export const measuredAuditCreated = "2000-01-01T00:00:00.000000000Z";
const initialAuditDigest = (account: string, space: string, incarnation: string, created: string) =>
  logDigest(JSON.stringify([account, space, incarnation, created]));

/** The record of a stored save; every other registration leaves without one. */
export function auditRecord(previous: string, { terminal }: Registration, save: AuditSave | undefined): TagAuditRecord | undefined {
  return terminal?.kind === "stored" && save ? { v: 1, previous, save, audit: terminal.audit } : undefined;
}

export const encodeAuditRecord = (record: TagAuditRecord) => JSON.stringify(record);
export const auditRecordDigest = (record: TagAuditRecord) => logDigest(encodeAuditRecord(record));
const isDigest = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

function validAssignment(value: unknown) {
  if (!closedFields(value, "object", "owner", "tag", "record")) return false;
  const { object, owner, tag, record } = value;
  return closedFields(object, "kind", "id") && object.kind === "channel" && typeof object.id === "string"
    && isPersonId(owner) && typeof tag === "string" && typeof record === "string";
}

function validSave(value: unknown) {
  if (!closedFields(value, "attempt", "position", "id", "digest")) return false;
  const { attempt, position, id, digest } = value;
  return isTagAttemptId(attempt) && positiveInteger(position) && position > 1 && isTagAttemptId(id) && isDigest(digest);
}

function validAudit(value: unknown) {
  if (!closedFields(value, "v", "seq", "op", "writer", "at", "before", "after")) return false;
  const { v, seq, op, writer, at, before, after } = value;
  return v === 1 && positiveInteger(seq) && op === "write" && recordedTagActor(writer) !== undefined && (at === 0 || positiveInteger(at))
    && (before === null || validAssignment(before)) && validAssignment(after);
}

function decodeAuditRecord(bytes: Uint8Array): TagAuditRecord | undefined {
  const text = Buffer.from(bytes).toString();
  let value: unknown;
  try { value = JSON.parse(text); } catch { return undefined; }
  if (!closedFields(value, "v", "previous", "save", "audit") || value.v !== 1 || !isDigest(value.previous)
    || !validSave(value.save) || !validAudit(value.audit)) return undefined;
  const record = value as TagAuditRecord;
  return encodeAuditRecord(record) === text ? record : undefined;
}

function validConfig(info: StreamInfo, space: string, incarnation: string, maxMessageSize: number) {
  const c = info.config, expected = archiveConfig(space, incarnation, { maxBytes: c.max_bytes, maxMessageSize });
  const mismatch = Object.entries(expected).find(([key, value]) => key !== "max_bytes" && key !== "metadata"
    && !isDeepStrictEqual(c[key as keyof typeof c], value) && !(value === false && c[key as keyof typeof c] === undefined));
  const metadata = c.metadata ?? {};
  return !mismatch && finite(c.max_bytes) && metadata[incarnationMetadata] === incarnation
    && Object.entries(metadata).every(([key, value]) => key === incarnationMetadata || key.startsWith("_nats.") && typeof value === "string")
    && !c.allow_msg_ttl && !c.allow_msg_schedules && !c.allow_msg_counter && !c.allow_atomic && !c.allow_batched
    && !c.no_ack && !c.sealed && !c.mirror && !c.sources?.length && !c.subject_transform && !c.republish
    && (!c.first_seq || c.first_seq === 1) && (!c.persist_mode || c.persist_mode === PersistMode.Default);
}

export async function provisionAuditArchive(manager: JetStreamManager, account: string, space: string, incarnation: string,
  limits: AuditArchiveLimits,
) {
  if (!finite(limits.maxBytes) || !finite(limits.maxMessageSize)) throw new Error("ChannelTagStoreUnsupported: invalid audit archive limit");
  const info = await manager.streams.add(archiveConfig(space, incarnation, limits)), created = normalizeAuditCreated(info.created);
  if (!created || !validConfig(info, space, incarnation, limits.maxMessageSize) || info.state.messages !== 0 || info.state.last_seq !== 0) {
    throw new Error("ChannelTagStoreUnsupported: invalid new audit archive");
  }
  return { created, last: 0, digest: initialAuditDigest(account, space, incarnation, created) } satisfies RegistrationAudit;
}

/** Every record of the archive, or undefined when it is not the one that the head's `audit` continues. */
export async function readAuditArchive(manager: JetStreamManager, account: string, space: string, incarnation: string,
  expected: RegistrationAudit, maxMessageSize: number,
): Promise<TagAuditRecord[] | undefined> {
  const { stream, prefix } = auditCoordinates(space), records: TagAuditRecord[] = [];
  try {
    const info = await manager.streams.info(stream), { first_seq, last_seq, messages } = info.state, created = normalizeAuditCreated(info.created);
    // Nothing was ever stored when messages and last are 0; otherwise first is 1, messages equals last, and every position is read and
    // checked against the chain. Optional deletion fields are not the proof.
    if (created !== expected.created || !validConfig(info, space, incarnation, maxMessageSize)
      || messages !== last_seq || messages > 0 && first_seq !== 1 || last_seq < expected.last) return undefined;
    let digest = initialAuditDigest(account, space, incarnation, created);
    if (expected.last === 0 && digest !== expected.digest) return undefined;
    for (let position = 1; position <= last_seq; position++) {
      const message = await manager.streams.getMessage(stream, { seq: position });
      if (!message) return undefined;
      const record = decodeAuditRecord(message.data);
      if (!record || record.previous !== digest || message.subject !== `${prefix}${record.audit.seq}`) return undefined;
      digest = auditRecordDigest(record);
      if (position === expected.last && digest !== expected.digest) return undefined;
      records.push(record);
    }
  } catch { return undefined; }
  return records;
}

async function recordAt(manager: JetStreamManager, stream: string, subject: string, position: number, body: Uint8Array) {
  try {
    const message = await manager.streams.getMessage(stream, { seq: position });
    if (!message) return "absent";
    return message.subject === subject && Buffer.from(message.data).equals(body) ? "same" : "other";
  } catch { return "unread"; }
}

/** Put one record at its exact position. Only a read says whether it is there, and only a proved absence sends it, at most twice. */
export async function putAuditRecord(manager: JetStreamManager, space: string, incarnation: string, position: number, record: TagAuditRecord) {
  const { stream, prefix } = auditCoordinates(space), subject = `${prefix}${record.audit.seq}`, body = Buffer.from(encodeAuditRecord(record));
  const h = headers();
  h.set(PubHeaders.ExpectedStreamHdr, stream);
  h.set(PubHeaders.ExpectedLastSeqHdr, String(position - 1));
  h.set(PubHeaders.MsgIdHdr, `${incarnation}:${record.save.id}`);
  for (let sends = 0; ; sends++) {
    const found = await recordAt(manager, stream, subject, position, body);
    if (found !== "absent" || sends === 2) return found === "same";
    try { await manager.jetstream().publish(subject, body, { headers: h, retries: 1 }); }
    catch { /* the next read decides whether the copy landed */ }
  }
}
