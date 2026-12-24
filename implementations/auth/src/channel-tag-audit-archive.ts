import { isDeepStrictEqual } from "node:util";
import { DiscardPolicy, PersistMode, PubHeaders, RetentionPolicy, StorageType, type JetStreamManager, type StreamInfo } from "@nats-io/jetstream";
import { headers } from "@nats-io/transport-node";
import { recordedTagActor, auditCreated, isPersonId, type Registration, type RegistrationAudit } from "./channel-tag-store.js";
import type { TagSave } from "./channel-tag-save-records.js";
import { closedFields } from "./tag-store-records.js";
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

export function normalizeAuditCreated(value: string) {
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?Z$/.exec(value);
  if (!match) return undefined;
  const normalized = `${match[1]}.${(match[2] ?? "").padEnd(9, "0")}Z`;
  return auditCreated(normalized) ? normalized : undefined;
}

/** Same fixed width as the broker value, used only before the archive exists. */
export const measuredAuditCreated = "2000-01-01T00:00:00.000000000Z";
export const initialAuditDigest = (account: string, space: string, incarnation: string, created: string) =>
  logDigest(JSON.stringify([account, space, incarnation, created]));

export function auditRecord(previous: string, row: Registration, position: number, id: string, digest: string,
): TagAuditRecord | undefined {
  const terminal = row.terminal;
  if (terminal?.kind !== "stored") return undefined;
  return { v: 1, previous, save: { attempt: row.attempt, position, id, digest }, audit: terminal.audit };
}

export const encodeAuditRecord = (record: TagAuditRecord) => JSON.stringify(record);
export const auditRecordDigest = (record: TagAuditRecord) => logDigest(encodeAuditRecord(record));

function validAudit(value: unknown): value is TagAuditRecord["audit"] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const audit = value as Partial<TagAuditRecord["audit"]>;
  const assignment = (item: unknown, nullable: boolean) => nullable && item === null || !!item && typeof item === "object" && !Array.isArray(item)
    && closedFields(item, "object", "owner", "tag", "record") && !!(item as { object?: unknown }).object
    && typeof (item as { object?: unknown }).object === "object" && !Array.isArray((item as { object?: unknown }).object)
    && closedFields((item as { object: object }).object, "kind", "id")
    && (item as { object: { kind?: unknown; id?: unknown } }).object.kind === "channel"
    && typeof (item as { object: { id?: unknown } }).object.id === "string"
    && isPersonId((item as { owner?: unknown }).owner) && typeof (item as { tag?: unknown }).tag === "string"
    && typeof (item as { record?: unknown }).record === "string";
  return closedFields(value, "v", "seq", "op", "writer", "at", "before", "after") && audit.v === 1
    && Number.isSafeInteger(audit.seq) && (audit.seq ?? 0) > 0 && audit.op === "write" && recordedTagActor(audit.writer) !== undefined
    && Number.isSafeInteger(audit.at) && (audit.at ?? -1) >= 0 && assignment(audit.before, true) && assignment(audit.after, false);
}

export function decodeAuditRecord(bytes: Uint8Array): TagAuditRecord | undefined {
  let value: unknown;
  try { value = JSON.parse(Buffer.from(bytes).toString()); } catch { return undefined; }
  if (!value || typeof value !== "object" || Array.isArray(value) || !closedFields(value, "v", "previous", "save", "audit")) return undefined;
  const record = value as Partial<TagAuditRecord>, save = record.save;
  if (record.v !== 1 || typeof record.previous !== "string" || !/^[a-f0-9]{64}$/.test(record.previous) || !save
    || !closedFields(save, "attempt", "position", "id", "digest") || !isTagAttemptId(save.attempt)
    || !Number.isSafeInteger(save.position) || save.position < 2 || !isTagAttemptId(save.id) || !/^[a-f0-9]{64}$/.test(save.digest)
    || !validAudit(record.audit)) return undefined;
  const complete = record as TagAuditRecord;
  return encodeAuditRecord(complete) === Buffer.from(bytes).toString() ? complete : undefined;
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

export type AuditArchiveHistory = Readonly<{ records: readonly TagAuditRecord[]; digests: readonly string[]; info: StreamInfo }>;
export async function readAuditArchive(manager: JetStreamManager, account: string, space: string, incarnation: string,
  expected: RegistrationAudit, maxMessageSize: number,
): Promise<AuditArchiveHistory | undefined> {
  const { stream, prefix } = auditCoordinates(space);
  let info: StreamInfo;
  try { info = await manager.streams.info(stream); } catch { return undefined; }
  const created = normalizeAuditCreated(info.created);
  // Nothing was ever stored when messages and last are 0; otherwise first is 1, messages equals last, and every position is read and checked against the chain. Optional deletion fields are not the proof.
  if (created !== expected.created || !validConfig(info, space, incarnation, maxMessageSize)
    || info.state.messages !== info.state.last_seq || info.state.messages > 0 && info.state.first_seq !== 1) return undefined;
  const records: TagAuditRecord[] = [], digests: string[] = [], subjects = new Set<number>();
  let previous = initialAuditDigest(account, space, incarnation, created);
  try {
    for (let position = 1; position <= info.state.last_seq; position++) {
      const message = await manager.streams.getMessage(stream, { seq: position }), record = message && decodeAuditRecord(message.data);
      const auditNumber = message ? Number(message.subject.slice(prefix.length)) : undefined;
      if (!message || auditNumber === undefined || !Number.isSafeInteger(auditNumber) || auditNumber < 1 || subjects.has(auditNumber)
        || message.subject !== `${prefix}${auditNumber}` || !record || record.audit.seq !== auditNumber || record.previous !== previous) return undefined;
      previous = auditRecordDigest(record);
      records.push(record); digests.push(previous); subjects.add(auditNumber);
    }
  } catch { return undefined; }
  if (expected.last > records.length || (expected.last === 0 ? expected.digest !== initialAuditDigest(account, space, incarnation, created)
    : digests[expected.last - 1] !== expected.digest)) return undefined;
  return { records, digests, info };
}

async function exactRecord(manager: JetStreamManager, stream: string, subject: string, position: number, body: Uint8Array) {
  try {
    const message = await manager.streams.getMessage(stream, { seq: position });
    return { read: true as const, found: message ? message.subject === subject && Buffer.from(message.data).equals(body) : undefined };
  } catch { return { read: false as const, found: undefined }; }
}

export async function putAuditRecord(manager: JetStreamManager, space: string, incarnation: string, position: number, record: TagAuditRecord) {
  const { stream, prefix } = auditCoordinates(space), subject = `${prefix}${record.audit.seq}`, body = Buffer.from(encodeAuditRecord(record));
  let result = await exactRecord(manager, stream, subject, position, body);
  if (!result.read) return false;
  if (result.found !== undefined) return result.found;
  const h = headers();
  h.set(PubHeaders.ExpectedStreamHdr, stream); h.set(PubHeaders.ExpectedLastSeqHdr, String(position - 1));
  h.set(PubHeaders.MsgIdHdr, `${incarnation}:${record.save.id}`);
  try { await manager.jetstream().publish(subject, body, { headers: h, retries: 1 }); } catch { /* read decides whether the copy landed */ }
  result = await exactRecord(manager, stream, subject, position, body);
  if (!result.read) return false;
  if (result.found !== undefined) return result.found;
  try { await manager.jetstream().publish(subject, body, { headers: h, retries: 1 }); } catch { /* final read decides */ }
  result = await exactRecord(manager, stream, subject, position, body);
  return result.read && result.found === true;
}
