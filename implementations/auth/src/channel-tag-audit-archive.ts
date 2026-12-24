import { isDeepStrictEqual } from "node:util";
import { DiscardPolicy, PersistMode, PubHeaders, RetentionPolicy, StorageType, type JetStreamManager, type StreamInfo } from "@nats-io/jetstream";
import { headers } from "@nats-io/transport-node";
import { logDigest } from "./channel-tag-log-records.js";
import { isTagAttemptId } from "./tag-store-broker.js";
import { operationStamp } from "./channel-tag-input.js";
import { auditCreated, registrationAudit, type RegistrationAudit } from "./channel-tag-store.js";

const incarnationMetadata = "cotal_tag_incarnation";

export type AuditSave = Readonly<{ position: number; id: string; digest: string }>;
export type TagAuditRecord = Readonly<{ v: 1; previous: string; save: Readonly<{ attempt: string; log: AuditSave }>; audit: RegistrationAudit }>;
export type TagAuditCandidate = Readonly<{ auditNumber: number; attempt: string; terminalId: string; marker: Readonly<{ position: number; digest: string }> }>;
export type AuditArchiveLimits = Readonly<{ maxBytes: number; maxMessageSize: number }>;
export type UnsignedAuditRecord = Readonly<Omit<TagAuditRecord, "audit"> & { audit: Readonly<{ created: string; last: number }> }>;

export function auditCoordinates(space: string) {
  const bucket = `cotal_tag_audit_${space}`;
  return { stream: `KV_${bucket}`, prefix: `$KV.${bucket}.` };
}

function finite(value: number) { return Number.isSafeInteger(value) && value > 0; }
function archiveConfig(space: string, incarnation: string, limits: AuditArchiveLimits) {
  const { stream, prefix } = auditCoordinates(space);
  return { name: stream, subjects: [`${prefix}*`], storage: StorageType.File, retention: RetentionPolicy.Limits, discard: DiscardPolicy.New,
    max_msgs: -1, max_bytes: limits.maxBytes, max_msg_size: limits.maxMessageSize, max_msgs_per_subject: 1, max_age: 0,
    discard_new_per_subject: true,
    deny_delete: true, deny_purge: true, allow_rollup_hdrs: false, allow_direct: false, num_replicas: 1,
    metadata: { [incarnationMetadata]: incarnation } };
}

export function normalizeAuditCreated(value: string) {
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})\.(\d{1,9})Z$/.exec(value);
  if (!match) return undefined;
  const fraction = match[2];
  if (fraction === undefined) return undefined;
  const normalized = `${match[1]}.${fraction.padEnd(9, "0")}Z`;
  return auditCreated(normalized) ? normalized : undefined;
}

/** Same fixed width as the broker value, used only before the archive exists. */
export const measuredAuditCreated = "2000-01-01T00:00:00.000000000Z";

export const initialAuditDigest = (account: string, space: string, incarnation: string, created: string) =>
  logDigest(JSON.stringify([account, space, incarnation, created]));

export function auditRecord(previous: string, candidate: TagAuditCandidate, audit: Pick<RegistrationAudit, "created" | "last">): UnsignedAuditRecord {
  return { v: 1, previous, save: { attempt: candidate.attempt,
    log: { position: candidate.marker.position + 1, id: candidate.terminalId, digest: candidate.marker.digest } }, audit };
}

export function auditRecordCandidate(record: TagAuditRecord): TagAuditCandidate {
  return { auditNumber: 0, attempt: record.save.attempt, terminalId: record.save.log.id,
    marker: { position: record.save.log.position - 1, digest: record.save.log.digest } };
}

export const auditRecordDigest = (record: UnsignedAuditRecord | TagAuditRecord) => logDigest(JSON.stringify({ v: record.v, previous: record.previous,
  save: record.save, audit: { created: record.audit.created, last: record.audit.last } }));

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
  const info = await manager.streams.add(archiveConfig(space, incarnation, limits));
  const created = normalizeAuditCreated(info.created);
  if (!created || !validConfig(info, space, incarnation, limits.maxMessageSize) || info.state.messages !== 0 || info.state.last_seq !== 0) {
    throw new Error("ChannelTagStoreUnsupported: invalid new audit archive");
  }
  return { created, last: 0, digest: initialAuditDigest(account, space, incarnation, created) } satisfies RegistrationAudit;
}

function decodeAuditRecord(bytes: Uint8Array): TagAuditRecord | undefined {
  let value: unknown;
  try { value = JSON.parse(Buffer.from(bytes).toString()); } catch { return undefined; }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Partial<TagAuditRecord>, save = record.save, log = save?.log;
  if (Object.keys(value).length !== 4 || record.v !== 1 || typeof record.previous !== "string" || !/^[a-f0-9]{64}$/.test(record.previous)
    || !save || Object.keys(save).length !== 2 || !isTagAttemptId(save.attempt) && operationStamp(save.attempt) === undefined
    || !log || Object.keys(log).length !== 3
    || !Number.isSafeInteger(log.position) || log.position < 2 || !isTagAttemptId(log.id)
    || !/^[a-f0-9]{64}$/.test(log.digest)
    || !registrationAudit(record.audit) || JSON.stringify(record) !== Buffer.from(bytes).toString()) return undefined;
  return record as TagAuditRecord;
}

export type AuditArchiveHistory = Readonly<{ records: readonly TagAuditRecord[]; auditNumbers: readonly number[]; digests: readonly string[]; info: StreamInfo }>;

export async function readAuditArchive(manager: JetStreamManager, account: string, space: string, incarnation: string,
  expected: RegistrationAudit, maxMessageSize: number,
): Promise<AuditArchiveHistory | undefined> {
  const { stream, prefix } = auditCoordinates(space);
  let info: StreamInfo;
  try { info = await manager.streams.info(stream); } catch { return undefined; }
  const created = normalizeAuditCreated(info.created);
  // Empty state is all zero; otherwise first is 1, messages equals last, and every position is chain-checked below. Optional deletion fields are not proof.
  if (created !== expected.created || !validConfig(info, space, incarnation, maxMessageSize)
    || info.state.messages !== info.state.last_seq || info.state.first_seq !== (info.state.messages ? 1 : 0)) return undefined;
  const records: TagAuditRecord[] = [], auditNumbers: number[] = [], digests: string[] = [];
  let previous = initialAuditDigest(account, space, incarnation, created);
  if (!Number.isSafeInteger(info.state.last_seq) || !Number.isSafeInteger(info.state.messages) || !Number.isSafeInteger(info.state.bytes)) return undefined;
  try {
    for (let position = 1; position <= info.state.last_seq; position++) {
      const message = await manager.streams.getMessage(stream, { seq: position });
      const record = message && decodeAuditRecord(message.data);
      const auditNumber = message ? Number(message.subject.slice(prefix.length)) : undefined;
      if (!message || auditNumber === undefined || !Number.isSafeInteger(auditNumber) || auditNumber < 1 || message.subject !== `${prefix}${auditNumber}`
        || auditNumbers.includes(auditNumber) || !record || record.audit.created !== created
        || record.audit.last !== position || record.previous !== previous) return undefined;
      previous = auditRecordDigest(record);
      if (record.audit.digest !== previous) return undefined;
      records.push(record);
      auditNumbers.push(auditNumber);
      digests.push(previous);
    }
  } catch { return undefined; }
  const after = await manager.streams.info(stream).catch(() => undefined);
  if (!after) return undefined;
  if (after.state.first_seq !== info.state.first_seq || after.state.last_seq !== info.state.last_seq
    || after.state.messages !== info.state.messages || after.state.bytes !== info.state.bytes) return undefined;
  if (expected.last > records.length || (expected.last === 0 ? expected.digest !== initialAuditDigest(account, space, incarnation, created)
    : digests[expected.last - 1] !== expected.digest)) return undefined;
  if (records.slice(expected.last).some((record, index) => record.previous !== (index === 0 ? expected.digest : records[expected.last + index - 1]?.audit.digest))) return undefined;
  return { records, auditNumbers, digests, info };
}

export async function auditArchiveMatches(manager: JetStreamManager, history: AuditArchiveHistory, space: string) {
  try {
    const info = await manager.streams.info(auditCoordinates(space).stream);
    return info.state.first_seq === history.info.state.first_seq && info.state.last_seq === history.info.state.last_seq
      && info.state.messages === history.info.state.messages && info.state.bytes === history.info.state.bytes;
  } catch { return false; }
}

export async function appendAuditRecord(manager: JetStreamManager, space: string, incarnation: string, auditNumber: number, record: TagAuditRecord) {
  if (!Number.isSafeInteger(auditNumber) || auditNumber < 1) return false;
  const { stream, prefix } = auditCoordinates(space), body = Buffer.from(JSON.stringify(record));
  try {
    const existing = await manager.streams.getMessage(stream, { seq: record.audit.last });
    if (existing) return existing.subject === `${prefix}${auditNumber}` && Buffer.from(existing.data).equals(body);
  } catch {
    const info = await manager.streams.info(stream).catch(() => undefined);
    if (!info || info.state.last_seq !== record.audit.last - 1) return false;
  }
  const h = headers();
  h.set(PubHeaders.ExpectedStreamHdr, stream);
  h.set(PubHeaders.ExpectedLastSeqHdr, String(record.audit.last - 1));
  h.set(PubHeaders.MsgIdHdr, `${incarnation}:${record.save.log.id}`);
  try {
    const ack = await manager.jetstream().publish(`${prefix}${auditNumber}`, body, { headers: h, retries: 1 });
    return ack.stream === stream && ack.seq === record.audit.last;
  } catch { return false; }
}

export async function readAuditRecord(manager: JetStreamManager, space: string, position: number, auditNumber: number, expected: TagAuditRecord) {
  const { stream, prefix } = auditCoordinates(space);
  try {
    const message = await manager.streams.getMessage(stream, { seq: position });
    return !!message && message.subject === `${prefix}${auditNumber}` && Buffer.from(message.data).equals(Buffer.from(JSON.stringify(expected)));
  } catch { return false; }
}
