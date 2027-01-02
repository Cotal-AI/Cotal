import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { isAccountNkey, isCasLoss, isUserNkey, observeBrokerConnectionIdentity } from "@cotal-ai/core";
import { DiscardPolicy, JetStreamApiCodes, JetStreamApiError, PersistMode, RetentionPolicy, StorageType, jetstreamManager,
  type StoredMsg, type StreamInfo } from "@nats-io/jetstream";
import type { NatsConnection } from "@nats-io/transport-node";
import { tagAppendHeaders, isTagAttemptId } from "./tag-store-broker.js";
import { tagRecordFits } from "./tag-store-head.js";
import { channelTagHeadKey, decodeRegistrationHead, liveFloor, type ChannelTagAppendResult, type Registration, type RegistrationAudit, type RegistrationHead,
  type RegistrationSnapshot } from "./channel-tag-store.js";
import { applyLogEvent, checkpointSlots, commonControlSlots, decodeCheckpoint, decodeLogEvent, encodeCheckpoint, encodeLogEvent, logDigest, membershipEndSlots,
  promisedSlots, rawTagPolicy, transitionHeader, type RequestAllocation, type RequestCheckpoint, type RequestLogEvent } from "./channel-tag-log-records.js";
import { channelTagTerminalGrowth, tagPolicyRevision } from "./channel-tag-terminal.js";
import type { RequestLogCut, RequestLogLimits, RequestLogPlacement, RequestLogPoint, RequestLogProofs } from "./channel-tag-log-proof.js";
import { auditCoordinates, measuredAuditCreated, provisionAuditArchive } from "./channel-tag-audit-archive.js";
import { widestPolicyHead } from "./policy-head-room.js";
import { personForbidStep } from "./channel-tag-policy-head.js";

export type RequestLogConnection = RequestLogPlacement & { nc: NatsConnection; user: string; proofs: RequestLogProofs };
export class ChannelTagStoreUnavailable extends Error {
  constructor(message: string, cause?: unknown) {
    super(`ChannelTagStoreUnavailable: ${message}`, { cause });
    this.name = "ChannelTagStoreUnavailable";
  }
}
/** Another record landed while the log was read. The log is whole: read it again. */
export class ChannelTagLogMoved extends ChannelTagStoreUnavailable {
  constructor() { super("the log moved during the read"); }
}

function requestLogCoordinates(space: string) {
  const bucket = `cotal_tag_operations_${space}`;
  return { stream: `KV_${bucket}`, subject: `$KV.${bucket}.${channelTagHeadKey}` };
}

function finite(value: number, max = Number.MAX_SAFE_INTEGER) { return Number.isSafeInteger(value) && value > 0 && value <= max; }
const unavailable = (cause: unknown): never => { throw new ChannelTagStoreUnavailable("cannot read the private head", cause); };

export function standaloneBrokerSession(nc: NatsConnection, serverId: string) {
  if (nc.info?.server_id !== serverId || nc.isClosed() || nc.isDraining() || nc.info?.cluster || nc.info?.connect_urls?.length
    || nc.info?.headers !== true || !finite(nc.info.client_id) || !finite(nc.info.max_payload)) {
    throw new ChannelTagStoreUnavailable("standalone broker session unproved");
  }
  return { server: nc.info.server_id, client: nc.info.client_id, payload: nc.info.max_payload };
}

function configFor(placement: RequestLogPlacement, limits: RequestLogLimits) {
  const { stream, subject } = requestLogCoordinates(placement.space);
  return { name: stream, subjects: [subject], storage: StorageType.File, retention: RetentionPolicy.Limits, discard: DiscardPolicy.New,
    max_msgs: limits.maxMessages, max_bytes: limits.maxBytes, max_msg_size: limits.maxMessageSize, max_msgs_per_subject: -1,
    max_age: 0, deny_delete: true, deny_purge: false, allow_rollup_hdrs: true, allow_direct: false, num_replicas: 1,
    ...(limits.duplicateWindow === undefined ? {} : { duplicate_window: limits.duplicateWindow }),
    metadata: { cotal_tag_incarnation: placement.incarnation } };
}

function streamLimits(info: StreamInfo): RequestLogLimits {
  return { maxMessages: info.config.max_msgs, maxBytes: info.config.max_bytes, maxMessageSize: info.config.max_msg_size,
    duplicateWindow: info.config.duplicate_window };
}

const configDigest = (placement: RequestLogPlacement, limits: RequestLogLimits, info: StreamInfo) =>
  logDigest(JSON.stringify([configFor(placement, limits), info.config.duplicate_window]));

export function validatePinnedStream<T extends object>(info: StreamInfo, created: string, incarnation: string, expected: T, errors: { replaced: string; unsupported: string }) {
  const c = info.config;
  if (info.created !== created || c.metadata?.cotal_tag_incarnation !== incarnation) {
    throw new ChannelTagStoreUnavailable(errors.replaced);
  }
  const mismatch = Object.entries(expected).find(([key, value]) => key !== "metadata" && !isDeepStrictEqual(Reflect.get(c, key), value)
    && !(value === false && Reflect.get(c, key) === undefined));
  if (mismatch || c.allow_msg_ttl || c.allow_msg_schedules || c.allow_msg_counter || c.allow_atomic || c.allow_batched
    || c.no_ack || c.sealed || c.mirror || c.sources?.length || c.subject_transform || c.republish || c.first_seq && c.first_seq !== 1
    || c.persist_mode && c.persist_mode !== PersistMode.Default) throw new Error(`${errors.unsupported}${mismatch ? ` (${mismatch[0]})` : ""}`);
}

function validateStream(placement: RequestLogPlacement, info: StreamInfo, created: string, limits: RequestLogLimits) {
  const expected = configFor(placement, limits);
  validatePinnedStream(info, created, placement.incarnation, expected, {
    replaced: "ChannelTagStoreReplaced: the broker store does not match the provisioned incarnation",
    unsupported: "ChannelTagStoreUnsupported: the stream cannot retain the private ordered head",
  });
}

async function connectLog(options: RequestLogConnection) {
  const { account, space, incarnation, user, nc, proofs } = options;
  if (!/^[A-Za-z0-9_-]+$/.test(space) || !isTagAttemptId(incarnation)) throw new Error("ChannelTagStoreUnsupported: invalid provisioned identity");
  if (!isAccountNkey(account) || !isUserNkey(user) || !nc.info?.server_id) throw new Error("ChannelTagStoreAccountUnproved: invalid or unavailable broker identity");
  const broker = await observeBrokerConnectionIdentity(nc, { user, account });
  if (broker.state !== "matched") throw new Error("ChannelTagStoreAccountUnproved: cannot bind the broker account");
  if (!proofs?.witness) throw new ChannelTagStoreUnavailable("independent witness required");
  if (!proofs.authority) throw new ChannelTagStoreUnavailable("independent writer epoch required");
  const session = () => standaloneBrokerSession(nc, broker.serverId);
  const boundSession = session();
  const checkSession = () => {
    if (!isDeepStrictEqual(session(), boundSession)) throw new ChannelTagStoreUnavailable("broker connection identity changed");
  };
  const time = proofs.authority.read();
  if (!time || !finite(time.epoch) || !finite(time.now)) throw new ChannelTagStoreUnavailable("independent writer epoch required");
  return { placement: Object.freeze({ account, space, incarnation }), ...requestLogCoordinates(space),
    manager: await jetstreamManager(nc).catch(unavailable), proofs, epoch: time.epoch, maxPayload: boundSession.payload, checkSession };
}

type LogConnection = Awaited<ReturnType<typeof connectLog>>;
export type LogBinding = Awaited<ReturnType<typeof bindLog>>;
export type RequestLogHistory = {
  snapshot: RegistrationSnapshot | undefined;
  /** May start with the point before a checkpoint. Find points by `seq`, never by array index. */
  points: RequestLogPoint[];
  spent: number;
  retained: number;
  rows: Map<string, RequestAllocation>;
};

function boundEnvelope(connection: LogConnection, limits: RequestLogLimits) {
  if (!finite(limits.maxMessages, 128) || !finite(limits.maxBytes) || !finite(limits.maxMessageSize) || !connection.proofs.authority.budget(limits)) {
    throw new ChannelTagStoreUnavailable("protected retained capacity unproved");
  }
  if (limits.duplicateWindow !== undefined && !finite(limits.duplicateWindow)) throw new ChannelTagStoreUnavailable("invalid duplicate window");
  const overhead = Buffer.byteLength(connection.subject) + 34;
  const envelope = { subject: connection.subject, maxMessageSize: limits.maxMessageSize, maxPayload: connection.maxPayload };
  if (!Number.isSafeInteger((limits.maxMessageSize + overhead) * limits.maxMessages)) {
    throw new ChannelTagStoreUnavailable("protected retained charge exceeds the exact integer range");
  }
  if (!tagRecordFits(envelope, limits.maxMessageSize, 0) || !tagRecordFits(envelope, 0, limits.maxMessageSize)) {
    throw new ChannelTagStoreUnavailable("native message or leader read-back envelope unproved");
  }
  return { overhead, envelope, maxCharge: limits.maxMessageSize + overhead };
}

function bindLog(connection: LogConnection, info: StreamInfo, created: string) {
  const limits = streamLimits(info);
  validateStream(connection.placement, info, created, limits);
  const config = configDigest(connection.placement, limits, info);
  return { ...connection, limits, created, config, ...boundEnvelope(connection, limits) };
}

export async function openRequestLog(options: RequestLogConnection & { created: string }) {
  if (!options.created) throw new Error("ChannelTagStoreUnsupported: missing creation pin");
  const connection = await connectLog(options);
  return bindLog(connection, await connection.manager.streams.info(connection.stream).catch(unavailable), options.created);
}

export function logTime(bound: LogBinding) {
  bound.checkSession();
  const time = bound.proofs.authority.read();
  if (!time || time.epoch !== bound.epoch || !finite(time.now)) throw new ChannelTagStoreUnavailable("stale or unproved writer epoch");
  if (!bound.proofs.authority.budget(bound.limits)) throw new ChannelTagStoreUnavailable("protected retained capacity unproved");
  return time.now;
}

export async function inspectRequestLog(bound: LogBinding) {
  const info = await bound.manager.streams.info(bound.stream).catch(unavailable);
  validateStream(bound.placement, info, bound.created, bound.limits);
  if (configDigest(bound.placement, bound.limits, info) !== bound.config) throw new ChannelTagStoreUnavailable("pinned stream configuration changed");
  return info;
}

type HeaderBinding = Pick<LogBinding, "stream">;
type FitBinding = Pick<LogBinding, "placement" | "stream" | "envelope" | "limits">;
type RoomBinding = Pick<LogBinding, "envelope" | "limits" | "maxCharge" | "overhead">;

function headerFor(bound: HeaderBinding, id: string, event: RequestLogEvent, previous?: Pick<RequestLogPoint, "seq" | "id">, rollup = false) {
  const header = tagAppendHeaders(bound.stream, id, previous?.seq ?? 0, previous?.id);
  header.set(transitionHeader, encodeLogEvent(event));
  if (rollup) header.set("Nats-Rollup", "sub");
  return header;
}

export function terminalFits(bound: LogBinding, head: RegistrationHead, position: number, ref: string, marker: string, terminal: string, kind: "save" | "terminal") {
  const prefix = `${bound.placement.incarnation}:`;
  const header = tagAppendHeaders(bound.stream, prefix + terminal, position, prefix + marker);
  header.set(transitionHeader, encodeLogEvent({ kind, ref, epoch: bound.epoch }));
  return tagRecordFits(bound.envelope, Buffer.byteLength(JSON.stringify(head)), Buffer.byteLength(header.toString()))
    && (kind !== "save" || requestRegFits(bound, head));
}

function pointFor(bound: LogBinding, head: RegistrationHead, id: string, body: Uint8Array, header: string, previous?: RequestLogPoint): RequestLogPoint {
  return Object.freeze({ ...bound.placement, stream: bound.stream, created: bound.created, config: bound.config,
    seq: (previous?.seq ?? 0) + 1, id, digest: logDigest(JSON.stringify([previous?.digest ?? null, header, logDigest(body)])),
    revision: tagPolicyRevision(rawTagPolicy(head)), floor: head.floor });
}

function reservedSlots(history: RequestLogHistory, event: RequestLogEvent) {
  const owed = [...history.rows.values()].reduce((sum, row) => sum + row.slots, 0);
  if (event.kind === "registration" || event.kind === "genesis" || event.kind === "policy") return owed + commonControlSlots + checkpointSlots + membershipEndSlots;
  if (event.kind === "control" || "terminalId" in event) return owed + checkpointSlots + membershipEndSlots;
  // Narrowing policy steps can use the kept place for a membership end.
  if (event.kind === "end") return owed + checkpointSlots;
  return owed;
}

function fits(bound: RoomBinding, history: RequestLogHistory, body: Uint8Array, header: string, event: RequestLogEvent) {
  const slots = reservedSlots(history, event);
  const charge = body.byteLength + Buffer.byteLength(header) + bound.overhead;
  return tagRecordFits(bound.envelope, body.byteLength, Buffer.byteLength(header))
    && history.retained + 1 + slots <= bound.limits.maxMessages
    && history.spent + charge + slots * bound.maxCharge <= bound.limits.maxBytes;
}

function decodeMessage(bound: LogBinding, history: RequestLogHistory, message: StoredMsg) {
  const previous = history.points.at(-1), header = message.header;
  const id = header?.get("Nats-Msg-Id");
  const event = decodeLogEvent(header?.get(transitionHeader) ?? "");
  if (!id?.startsWith(`${bound.placement.incarnation}:`) || !isTagAttemptId(id.slice(bound.placement.incarnation.length + 1)) || !event
    || message.subject !== bound.subject || message.seq !== (previous?.seq ?? 0) + 1
    || history.points.some(point => point.id === id) || event.kind === "checkpoint"
    || header?.toString() !== headerFor(bound, id, event, previous).toString()) {
    throw new Error("wrong native predecessor or transition header");
  }
  const snapshot = decodeRegistrationHead(message.data, bound.placement.space, message.seq);
  if (!snapshot?.indexProved || !Buffer.from(message.data).equals(Buffer.from(JSON.stringify(snapshot.head)))) throw new Error("invalid registration index or encoded head");
  const { head } = snapshot;
  if ((head as RegistrationHead & { incarnation?: unknown }).incarnation !== bound.placement.incarnation) throw new Error("wrong head incarnation");
  const point = pointFor(bound, head, id, message.data, header.toString(), previous);
  if (event.kind === "external" && !bound.proofs.witness.external(point, message.data)) throw new Error("unproved external fixture transition");
  if (!applyLogEvent(history.rows, history.snapshot?.head, head, event, message.seq, id, previous?.id, logDigest(message.data))
    || (event.kind === "genesis" || event.kind === "registration" || event.kind === "control" || event.kind === "external" || event.kind === "save" || event.kind === "policy" || event.kind === "end") && !requestRegFits(bound, head)
    || !fits(bound, history, message.data, header.toString(), event)) {
    throw new Error("invalid typed transition or reservation");
  }
  history.points.push(point);
  history.snapshot = snapshot;
  history.spent += message.data.byteLength + Buffer.byteLength(header.toString()) + bound.overhead;
  history.retained++;
}

function checkpointRows(history: RequestLogHistory): RequestCheckpoint["rows"] {
  return [...history.rows].map(([attempt, row]) => ({ attempt, ...row }));
}

/** The registrations that a checkpoint leaves out, and the end of the archive that holds their results. */
type CheckpointLeaving = Readonly<{ attempts: ReadonlySet<string>; audit: RegistrationAudit }>;
function checkpointFor(history: RequestLogHistory, leaving?: CheckpointLeaving): RequestCheckpoint {
  const point = history.points.at(-1), head = history.snapshot?.head;
  if (!point || !head) throw new Error("ChannelTagTransitionUnproved: checkpoint needs a complete history");
  const before = { position: point.seq, id: point.id, digest: point.digest, revision: point.revision, floor: point.floor }, rows = checkpointRows(history);
  if (!leaving) return { v: 1, before, rows, head };
  const floor = liveFloor(head);
  if (floor === undefined) throw new Error("ChannelTagTransitionUnproved: checkpoint needs a live floor");
  const stays = ({ attempt }: { attempt: string }) => !leaving.attempts.has(attempt);
  const registrations = Object.fromEntries(Object.entries(head.registrations).filter(([, row]) => stays(row)));
  return { v: 1, before, rows: rows.filter(stays), head: { ...head, floor, audit: leaving.audit, registrations } };
}

function pointBefore(bound: LogBinding, checkpoint: RequestCheckpoint): RequestLogPoint {
  return Object.freeze({ ...bound.placement, stream: bound.stream, created: bound.created, config: bound.config,
    seq: checkpoint.before.position, id: checkpoint.before.id, digest: checkpoint.before.digest,
    revision: checkpoint.before.revision, floor: checkpoint.before.floor });
}

function startCheckpoint(bound: LogBinding, message: Pick<StoredMsg, "subject" | "seq" | "data" | "header">,
  retained: number, spent: number,
): RequestLogHistory {
  const header = message.header, id = header?.get("Nats-Msg-Id"), event = decodeLogEvent(header?.get(transitionHeader) ?? "");
  const checkpoint = decodeCheckpoint(Buffer.from(message.data).toString(), bound.placement.incarnation);
  if (!id?.startsWith(`${bound.placement.incarnation}:`) || !isTagAttemptId(id.slice(bound.placement.incarnation.length + 1))
    || event?.kind !== "checkpoint" || header?.get("Nats-Rollup") !== "sub" || !checkpoint
    || message.subject !== bound.subject || message.seq !== checkpoint.before.position + 1
    || header.toString() !== headerFor(bound, id, event, pointBefore(bound, checkpoint), true).toString()) {
    throw new Error("invalid checkpoint record");
  }
  const snapshot = decodeRegistrationHead(Buffer.from(JSON.stringify(checkpoint.head)), bound.placement.space, message.seq);
  if (!snapshot?.indexProved || (checkpoint.head as RegistrationHead & { incarnation?: unknown }).incarnation !== bound.placement.incarnation
    || !requestRegFits(bound, checkpoint.head)) {
    throw new Error("invalid checkpoint head");
  }
  const before = pointBefore(bound, checkpoint);
  const point = pointFor(bound, checkpoint.head, id, message.data, header.toString(), before);
  const rows = new Map(checkpoint.rows.map(({ attempt, ...row }) => [attempt, row]));
  const history: RequestLogHistory = { snapshot, points: [before, point], spent, retained, rows };
  if (!fits(bound, { ...history, spent: 0, retained: 0 }, message.data, header.toString(), event)) throw new Error("checkpoint exceeds the bound");
  // The body cannot show that rows came from removed entries, that stored results agreed with policy and audit, or that writers were members then.
  // The writer read those entries and the witness attests these bytes.
  return history;
}

export async function readRequestLog(bound: LogBinding): Promise<RequestLogHistory> {
  logTime(bound);
  const info = await inspectRequestLog(bound);
  const { first_seq, last_seq, messages, bytes } = info.state;
  if (!finite(first_seq) || !finite(last_seq) || messages < 1 || messages > bound.limits.maxMessages || first_seq > last_seq) {
    throw new ChannelTagStoreUnavailable("incomplete retained history");
  }
  const moved = async () => {
    const { state } = await inspectRequestLog(bound);
    return state.first_seq !== first_seq || state.last_seq !== last_seq || state.messages !== messages || state.bytes !== bytes;
  };
  let history: RequestLogHistory | undefined, readableStart = -1;
  try {
    const retained: StoredMsg[] = [];
    for (let seq = last_seq; seq >= first_seq; seq--) {
      const message = await bound.manager.streams.getMessage(bound.stream, { seq });
      if (!message) throw new Error("missing leader message");
      retained.unshift(message);
      const event = decodeLogEvent(message.header?.get(transitionHeader) ?? "");
      if (event?.kind === "checkpoint" || seq === 1) break;
    }
    const first = retained[0];
    if (!first) throw new Error("retained history start is missing");
    readableStart = first.seq;
    const event = decodeLogEvent(first.header?.get(transitionHeader) ?? "");
    if (event?.kind === "checkpoint") history = startCheckpoint(bound, first, 1,
      first.data.byteLength + Buffer.byteLength(first.header?.toString() ?? "") + bound.overhead);
    else {
      if (first.seq !== 1) throw new Error("retained history has no genesis or checkpoint");
      history = { points: [], spent: 0, retained: 0, rows: new Map(), snapshot: undefined };
      decodeMessage(bound, history, first);
    }
    for (const message of retained.slice(1)) {
      decodeMessage(bound, history, message);
    }
  } catch (cause) {
    if (await moved()) throw new ChannelTagLogMoved();
    throw new ChannelTagStoreUnavailable("invalid retained history transition", cause);
  }
  if (await moved()) throw new ChannelTagLogMoved();
  logTime(bound);
  if (!history || first_seq === readableStart && (history.spent !== bytes || history.retained !== messages)
    || first_seq < readableStart && (messages <= history.retained || bytes <= history.spent || messages > last_seq - first_seq + 1)
    || !bound.proofs.witness.check(history.points, bound.epoch)) {
    // The witness also refuses while a record it knows of is on its way to the log.
    if (await moved()) throw new ChannelTagLogMoved();
    throw new ChannelTagStoreUnavailable("checkpoint cannot prove current history through possible suffix");
  }
  history.spent = bytes;
  history.retained = messages;
  return history;
}

/**
 * `admitted`, when given, is read inside the authority's callback after its cut and before the witness's `begin` and the publish, with no `await` between;
 * when it is false nothing is dispatched and the witness gets no new intent. Nothing holds it true until the broker accepts the record.
 */
export async function appendRequestLog(bound: LogBinding, history: RequestLogHistory, head: RegistrationHead, event: Exclude<RequestLogEvent, { kind: "external" }>,
  nonce = randomUUID(), row?: RequestLogCut["row"], checked?: RequestLogCut["checked"], admitted?: () => boolean,
): Promise<ChannelTagAppendResult> {
  const previous = history.points.at(-1), id = `${bound.placement.incarnation}:${nonce}`;
  const body = Buffer.from(JSON.stringify(head)), header = headerFor(bound, id, event, previous), encodedHeader = header.toString();
  const point = pointFor(bound, head, id, body, encodedHeader, previous);
  const rows = new Map(history.rows);
  if (!applyLogEvent(rows, history.snapshot?.head, head, event, point.seq, id, previous?.id, logDigest(body))) {
    throw new Error("ChannelTagTransitionUnproved: immutable registration or terminal");
  }
  if ((event.kind === "registration" || event.kind === "control" || event.kind === "policy" || event.kind === "end") && !requestRegFits(bound, head)) return "unavailable";
  if (!fits(bound, { ...history, rows }, body, encodedHeader, event)) {
    if (!checkpointTarget(event)) return "unavailable";
    const compacted = await checkpointRequestLog(bound, history, head, event, undefined, undefined, admitted);
    return "terminalId" in event ? "unavailable" : compacted;
  }
  const at = logTime(bound);
  const kind = event.kind === "terminal" && history.rows.get(event.ref)?.recovery ? "abort" : event.kind;
  const prior = history.snapshot?.head;
  const personForbid = prior && (kind === "policy" || kind === "end") ? personForbidStep(prior, head) : undefined;
  const result = await bound.proofs.authority.accept({ kind, epoch: bound.epoch, at: kind === "policy" || kind === "end" ? at : head.now,
    floor: liveFloor(head) ?? head.floor, row, checked, ...(personForbid === undefined ? {} : { personForbid }) }, async (): Promise<ChannelTagAppendResult> => {
    if (admitted && !admitted()) return "unavailable";
    if (!bound.proofs.witness.begin(previous ?? null, point)) return "unknown";
    let ack;
    try { ack = await bound.manager.jetstream().publish(bound.subject, body, { headers: header, retries: 1 }); }
    catch (error) {
      if (isCasLoss(error) || error instanceof JetStreamApiError && error.code === 10070) {
        try { bound.proofs.witness.settle(point, "excluded"); } catch { return "unknown"; }
        return "moved";
      }
      return "unknown";
    }
    if (ack.duplicate || ack.stream !== bound.stream || ack.seq !== point.seq) return "unknown";
    try { bound.proofs.witness.settle(point, "landed"); } catch { return "unknown"; }
    return "landed";
  });
  return result === "authority" ? "unavailable" : result;
}

/** True when the head fits both retained forms and the policy entry fits directly or after one checkpoint. */
export function policyLogFits(bound: LogBinding, history: RequestLogHistory, head: RegistrationHead, kind: "policy" | "end"): boolean {
  const previous = history.points.at(-1), id = `${bound.placement.incarnation}:${"x".repeat(36)}`;
  const event = { kind, epoch: bound.epoch }, body = Buffer.from(JSON.stringify(head));
  const header = headerFor(bound, id, event, previous).toString();
  return requestRegFits(bound, head) && (fits(bound, history, body, header, event) || checkpointFits(bound, history, head, event));
}

export function registrationRoom(bound: LogBinding, history: RequestLogHistory, head: RegistrationHead, row: Registration): "fits" | "checkpoint" | "full" {
  const previous = history.snapshot?.head, count = Object.keys(head.registrations).length, event = { kind: "registration" as const, epoch: bound.epoch, ref: row.attempt };
  if (!previous) throw new Error("ChannelTagTransitionUnproved: registration needs a complete history");
  const rows = new Map(history.rows), id = `${bound.placement.incarnation}:${"x".repeat(36)}`, prior = history.points.at(-1);
  let valid = applyLogEvent(rows, previous, head, event, (prior?.seq ?? 0) + 1, id, prior?.id, logDigest(JSON.stringify(head)));
  if (!valid && previous.capacity !== null && count > previous.capacity) {
    valid = applyLogEvent(new Map(history.rows), { ...previous, capacity: count }, { ...head, capacity: count }, event,
      (prior?.seq ?? 0) + 1, id, prior?.id, logDigest(JSON.stringify(head)));
    if (valid) return "full";
  }
  if (!valid) throw new Error("ChannelTagTransitionUnproved: immutable registration or terminal");
  if (!requestRegFits(bound, head)) return "full";
  const body = Buffer.from(JSON.stringify(head)), header = headerFor(bound, id, event, prior).toString();
  if (fits(bound, { ...history, rows }, body, header, event)) return "fits";
  return checkpointPlan(bound, history, head, event) ? "checkpoint" : "full";
}

function newestOpenMarker(history: RequestLogHistory) {
  const newest = history.points.at(-1)?.seq;
  return [...history.rows.values()].some(row => {
    const marker = row.recovery ?? row.marker;
    return marker?.position === newest && history.snapshot?.head.registrations[row.key]?.terminal === undefined;
  });
}

const checkpointTarget = (event: RequestLogEvent): boolean =>
  event.kind === "registration" || event.kind === "control" || event.kind === "policy" || event.kind === "end" || "terminalId" in event;

function targetFitsCheckpoint(bound: LogBinding, history: RequestLogHistory, head: RegistrationHead,
  event: RequestLogEvent, checkpoint: RequestCheckpoint, checkpointPoint: RequestLogPoint,
  checkpointBody: Uint8Array, checkpointHeader: string,
) {
  const rows = new Map(checkpoint.rows.map(({ attempt, ...row }) => [attempt, row]));
  const id = `${bound.placement.incarnation}:${"x".repeat(36)}`;
  const header = headerFor(bound, id, event, checkpointPoint).toString();
  const body = Buffer.from(JSON.stringify(head));
  if (!applyLogEvent(rows, checkpoint.head, head, event, checkpointPoint.seq + 1, id, checkpointPoint.id, logDigest(body))) return false;
  const compact: RequestLogHistory = { snapshot: history.snapshot, points: [pointBefore(bound, checkpoint), checkpointPoint], rows,
    retained: 1, spent: checkpointBody.byteLength + Buffer.byteLength(checkpointHeader) + bound.overhead };
  return fits(bound, compact, body, header, event);
}

function checkpointPlan(bound: LogBinding, history: RequestLogHistory, head: RegistrationHead, target: RequestLogEvent,
  leaving?: CheckpointLeaving, nonce = randomUUID(),
) {
  if (!checkpointTarget(target) || leaving && target.kind !== "registration") return undefined;
  const previous = history.points.at(-1);
  if (!previous || !history.snapshot || (target.kind === "registration" || target.kind === "policy" || target.kind === "end") && !requestRegFits(bound, head)) return undefined;
  const checkpoint = checkpointFor(history, leaving), event = { kind: "checkpoint" as const, epoch: bound.epoch };
  const id = `${bound.placement.incarnation}:${nonce}`, body = Buffer.from(encodeCheckpoint(checkpoint));
  const header = headerFor(bound, id, event, previous, true), encodedHeader = header.toString();
  const point = pointFor(bound, checkpoint.head, id, body, encodedHeader, previous);
  const encoded = { subject: bound.subject, seq: point.seq, data: body, header };
  let decoded: RequestLogHistory;
  try { decoded = startCheckpoint(bound, encoded, 1, body.byteLength + Buffer.byteLength(encodedHeader) + bound.overhead); }
  catch { return undefined; }
  const rows = new Map(checkpoint.rows.map(({ attempt, ...allocation }) => [attempt, allocation]));
  if (!isDeepStrictEqual(decoded.rows, rows) || !isDeepStrictEqual(decoded.snapshot?.head, checkpoint.head)
    || !fits(bound, { ...history, rows }, body, encodedHeader, event)
    || !targetFitsCheckpoint(bound, history, head, target, checkpoint, point, body, encodedHeader)) return undefined;
  return { checkpoint, event, id, body, header, point };
}

export function checkpointFits(bound: LogBinding, history: RequestLogHistory, head: RegistrationHead, target: RequestLogEvent,
  leaving?: CheckpointLeaving,
) {
  return checkpointPlan(bound, history, head, target, leaving, "00000000-0000-4000-8000-000000000000") !== undefined;
}

export async function checkpointRequestLog(bound: LogBinding, history: RequestLogHistory, head: RegistrationHead,
  target: RequestLogEvent, leaving?: CheckpointLeaving, nonce = randomUUID(), admitted?: () => boolean,
): Promise<ChannelTagAppendResult> {
  const previous = history.points.at(-1);
  const plan = checkpointPlan(bound, history, head, target, leaving, nonce);
  if (!previous || !plan) return "unavailable";
  const { checkpoint, body, header, point } = plan;
  const at = logTime(bound);
  const result = await bound.proofs.authority.accept({ kind: "checkpoint", epoch: bound.epoch, at: target.kind === "policy" || target.kind === "end" ? at : checkpoint.head.now,
    floor: liveFloor(checkpoint.head) ?? checkpoint.head.floor, ...(leaving ? { audit: leaving.audit } : {}) }, async (): Promise<ChannelTagAppendResult> => {
    // A newest open marker needs the next position, so a checkpoint takes it only when that result is proved not to come.
    if (newestOpenMarker(history) && !bound.proofs.witness.excludes(point.seq, bound.epoch)) return "unavailable";
    if (admitted && !admitted()) return "unavailable";
    if (!bound.proofs.witness.begin(previous, point)) return "unknown";
    try {
      const ack = await bound.manager.jetstream().publish(bound.subject, body, { headers: header, retries: 1 });
      if (ack.duplicate || ack.stream !== bound.stream || ack.seq !== point.seq) return "unknown";
      bound.proofs.witness.settle(point, "landed");
      return "moved";
    } catch (error) {
      if (isCasLoss(error) || error instanceof JetStreamApiError && error.code === 10070) {
        try { bound.proofs.witness.settle(point, "excluded"); } catch { return "unknown"; }
        return "moved";
      }
      return "unknown";
    }
  });
  if (result === "authority") return "unavailable";
  if (result === "moved" || result === "unavailable") return result;
  try {
    const fresh = await readRequestLog(bound);
    return fresh.points.some(candidate => candidate.seq > previous.seq) ? "moved" : "unknown";
  } catch { return "unknown"; }
}

export async function provisionRequestLog(options: RequestLogConnection, head: RegistrationHead, limits: RequestLogLimits,
  auditMaxBytes: number,
) {
  const connection = await connectLog(options);
  const measured = { ...head, audit: { created: measuredAuditCreated, last: 0,
    digest: "0".repeat(64) } };
  if (head.audit !== undefined || (head as RegistrationHead & { incarnation?: unknown }).incarnation !== connection.placement.incarnation
    || head.space !== connection.placement.space || !applyLogEvent(new Map(), undefined, measured,
      { kind: "genesis", epoch: connection.epoch }, 1, connection.placement.incarnation, undefined, "")) {
    throw new ChannelTagStoreUnavailable("invalid first-use genesis");
  }
  if (!decodeRegistrationHead(Buffer.from(JSON.stringify(measured)), head.space, 1)?.indexProved) throw new ChannelTagStoreUnavailable("invalid first-use genesis");
  const capacity = boundEnvelope(connection, limits);
  const provisional = { ...connection, limits, ...capacity };
  const nonce = randomUUID(), id = `${connection.placement.incarnation}:${nonce}`;
  const body = Buffer.from(JSON.stringify(measured)), event = { kind: "genesis" as const, epoch: connection.epoch };
  const header = headerFor(provisional, id, event).toString();
  const history: RequestLogHistory = { snapshot: undefined, points: [], rows: new Map(), spent: 0, retained: 0 };
  // A first use can be claimed only once, so a log that could not go on is refused before that.
  if (!finite(auditMaxBytes)) throw new ChannelTagStoreUnavailable("invalid audit archive limit");
  if (!requestRegFits(provisional, measured) || !fits(provisional, history, body, header, event) || !firstUseFits(provisional, measured)) {
    throw new ChannelTagStoreUnavailable("first-use genesis exceeds the retained reservation");
  }
  if (!options.proofs.witness.claim(connection.placement)) throw new ChannelTagStoreUnavailable("independent first-use claim unproved");
  try {
    await connection.manager.streams.info(connection.stream);
    throw new Error("placement already exists");
  } catch (error) {
    if (!(error instanceof JetStreamApiError) || error.code !== JetStreamApiCodes.StreamNotFound) {
      throw new ChannelTagStoreUnavailable("cannot establish first-use placement", error);
    }
  }
  try {
    await connection.manager.streams.info(auditCoordinates(connection.placement.space).stream);
    throw new Error("placement already exists");
  } catch (error) {
    if (!(error instanceof JetStreamApiError) || error.code !== JetStreamApiCodes.StreamNotFound) {
      throw new ChannelTagStoreUnavailable("cannot establish first-use placement", error);
    }
  }
  const audit = await provisionAuditArchive(connection.manager, connection.placement.account, connection.placement.space,
    connection.placement.incarnation, { maxBytes: auditMaxBytes, maxMessageSize: limits.maxMessageSize });
  const first = { ...head, audit };
  const info = await connection.manager.streams.add(configFor(connection.placement, limits));
  const bound = bindLog(connection, info, info.created);
  if (info.state.last_seq !== 0 || info.state.messages !== 0 || await appendRequestLog(bound, {
    snapshot: undefined, points: [], rows: new Map(), spent: 0, retained: 0,
  }, first, { kind: "genesis", epoch: bound.epoch }, nonce) !== "landed") throw new ChannelTagStoreUnavailable("first-use genesis acknowledgement unproved");
  await readRequestLog(bound);
  return info.created;
}

function requestRegForms(bound: FitBinding, head: RegistrationHead) {
  if (head.now === null) return undefined;
  // Sizes only. A control may widen these integers, so a head that passes also passes every later control entry.
  const widest = { ...widestPolicyHead(head), fence: Number.MAX_SAFE_INTEGER, horizon: Number.MAX_SAFE_INTEGER, floor: head.now, lastTime: head.now,
    ...(head.audit ? { audit: { ...head.audit, last: Number.MAX_SAFE_INTEGER } } : {}) };
  const pending = Object.values(head.registrations).filter(row => row.terminal === undefined && row.stop === undefined).length;
  // The byte reservation covers retained messages; this bound covers growth of every full-head copy.
  const revision = tagPolicyRevision(rawTagPolicy(widest));
  const growth = 128 + pending * (channelTagTerminalGrowth + (revision?.length ?? 0));
  const future = Buffer.byteLength(JSON.stringify(widest)) + growth;
  const marker = { kind: "prepare-save", epoch: Number.MAX_SAFE_INTEGER, ref: "x".repeat(36), terminalId: "x".repeat(36), digest: "x".repeat(64) } as const;
  const id = `${bound.placement.incarnation}:${"x".repeat(36)}`;
  const header = tagAppendHeaders(bound.stream, id, Number.MAX_SAFE_INTEGER, id);
  header.set(transitionHeader, encodeLogEvent(marker));
  const largestMarker = { ...marker, position: Number.MAX_SAFE_INTEGER, id };
  const rows = Object.entries(head.registrations).map(([key, row]) => ({ attempt: row.attempt, key, epoch: Number.MAX_SAFE_INTEGER,
    slots: row.terminal ? 0 : promisedSlots, marker: largestMarker,
    recovery: { ...largestMarker, kind: "recovery" as const }, cleanup: true as const }));
  const before = { position: Number.MAX_SAFE_INTEGER, id, digest: "x".repeat(64),
    revision, floor: widest.floor };
  const checkpoint = encodeCheckpoint({ v: 1, before, rows, head: widest });
  const checkpointHeader = headerFor(bound, id, { kind: "checkpoint", epoch: Number.MAX_SAFE_INTEGER }, {
    seq: Number.MAX_SAFE_INTEGER, id,
  }, true);
  return { next: { body: future, header: Buffer.byteLength(header.toString()) },
    checkpoint: { body: Buffer.byteLength(checkpoint) + growth, header: Buffer.byteLength(checkpointHeader.toString()) } };
}

function requestRegFits(bound: FitBinding, head: RegistrationHead) {
  const forms = requestRegForms(bound, head);
  if (!forms) return false;
  return tagRecordFits(bound.envelope, forms.next.body, forms.next.header)
    && tagRecordFits(bound.envelope, forms.checkpoint.body, forms.checkpoint.header);
}

function firstUseFits(bound: FitBinding & Pick<LogBinding, "overhead" | "maxCharge">, head: RegistrationHead) {
  const forms = requestRegForms(bound, head);
  if (!forms) return false;
  const charge = (form: { body: number; header: number }) => form.body + form.header + bound.overhead;
  const slots = checkpointSlots + membershipEndSlots;
  return 2 + slots <= bound.limits.maxMessages
    && charge(forms.next) + charge(forms.checkpoint) + slots * bound.maxCharge <= bound.limits.maxBytes;
}
