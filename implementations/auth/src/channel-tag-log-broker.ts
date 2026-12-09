import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { isAccountNkey, isCasLoss, isUserNkey, observeBrokerConnectionIdentity } from "@cotal-ai/core";
import { DiscardPolicy, JetStreamApiCodes, JetStreamApiError, PersistMode, RetentionPolicy, StorageType, jetstreamManager,
  type StoredMsg, type StreamInfo } from "@nats-io/jetstream";
import type { NatsConnection } from "@nats-io/transport-node";
import { tagAppendHeaders, isTagAttemptId } from "./tag-store-broker.js";
import { tagRecordFits } from "./tag-store-head.js";
import { channelTagHeadKey, decodeRegistrationHead, liveFloor, type ChannelTagAppendResult, type RegistrationHead, type RegistrationSnapshot } from "./channel-tag-store.js";
import { applyLogEvent, commonControlSlots, decodeLogEvent, encodeLogEvent, logDigest, rawTagPolicy, transitionHeader,
  type RequestAllocation, type RequestLogEvent } from "./channel-tag-log-records.js";
import { channelTagTerminalGrowth, tagPolicyRevision } from "./channel-tag-terminal.js";
import type { RequestLogCut, RequestLogLimits, RequestLogPlacement, RequestLogPoint, RequestLogProofs } from "./channel-tag-log-proof.js";

export type RequestLogConnection = RequestLogPlacement & { nc: NatsConnection; user: string; proofs: RequestLogProofs };
export class ChannelTagStoreUnavailable extends Error {
  constructor(message: string, cause?: unknown) {
    super(`ChannelTagStoreUnavailable: ${message}`, { cause });
    this.name = "ChannelTagStoreUnavailable";
  }
}

function requestLogCoordinates(space: string) {
  const bucket = `cotal_tag_operations_${space}`;
  return { stream: `KV_${bucket}`, subject: `$KV.${bucket}.${channelTagHeadKey}` };
}

function finite(value: number, max = Number.MAX_SAFE_INTEGER) { return Number.isSafeInteger(value) && value > 0 && value <= max; }
const unavailable = (cause: unknown): never => { throw new ChannelTagStoreUnavailable("cannot read the private head", cause); };

function configFor(placement: RequestLogPlacement, limits: RequestLogLimits) {
  const { stream, subject } = requestLogCoordinates(placement.space);
  return { name: stream, subjects: [subject], storage: StorageType.File, retention: RetentionPolicy.Limits, discard: DiscardPolicy.New,
    max_msgs: limits.maxMessages, max_bytes: limits.maxBytes, max_msg_size: limits.maxMessageSize, max_msgs_per_subject: -1,
    max_age: 0, deny_delete: true, deny_purge: true, allow_rollup_hdrs: false, allow_direct: false, num_replicas: 1,
    ...(limits.duplicateWindow === undefined ? {} : { duplicate_window: limits.duplicateWindow }),
    metadata: { cotal_tag_incarnation: placement.incarnation } };
}

function streamLimits(info: StreamInfo): RequestLogLimits {
  return { maxMessages: info.config.max_msgs, maxBytes: info.config.max_bytes, maxMessageSize: info.config.max_msg_size,
    duplicateWindow: info.config.duplicate_window };
}

const configDigest = (placement: RequestLogPlacement, limits: RequestLogLimits, info: StreamInfo) =>
  logDigest(JSON.stringify([configFor(placement, limits), info.config.duplicate_window]));

function validateStream(placement: RequestLogPlacement, info: StreamInfo, created: string, limits: RequestLogLimits) {
  const c = info.config, expected = configFor(placement, limits);
  if (info.created !== created || c.metadata?.cotal_tag_incarnation !== placement.incarnation) {
    throw new ChannelTagStoreUnavailable("ChannelTagStoreReplaced: the broker store does not match the provisioned incarnation");
  }
  const mismatch = Object.entries(expected).find(([key, value]) => key !== "metadata" && !isDeepStrictEqual(c[key as keyof typeof c], value)
    && !(value === false && c[key as keyof typeof c] === undefined));
  if (mismatch
    || c.allow_msg_ttl || c.allow_msg_schedules || c.allow_msg_counter || c.allow_atomic || c.allow_batched
    || c.no_ack || c.sealed || c.mirror || c.sources?.length || c.subject_transform || c.republish || c.first_seq && c.first_seq !== 1
    || c.persist_mode && c.persist_mode !== PersistMode.Default) {
    throw new Error(`ChannelTagStoreUnsupported: the stream cannot retain the private ordered head${mismatch ? ` (${mismatch[0]})` : ""}`);
  }
}

async function connectLog(options: RequestLogConnection) {
  const { account, space, incarnation, user, nc, proofs } = options;
  if (!/^[A-Za-z0-9_-]+$/.test(space) || !isTagAttemptId(incarnation)) throw new Error("ChannelTagStoreUnsupported: invalid provisioned identity");
  if (!isAccountNkey(account) || !isUserNkey(user) || !nc.info?.server_id) throw new Error("ChannelTagStoreAccountUnproved: invalid or unavailable broker identity");
  const broker = await observeBrokerConnectionIdentity(nc, { user, account });
  if (broker.state !== "matched") throw new Error("ChannelTagStoreAccountUnproved: cannot bind the broker account");
  if (!proofs?.witness) throw new ChannelTagStoreUnavailable("independent witness required");
  if (!proofs.authority) throw new ChannelTagStoreUnavailable("independent writer epoch required");
  const session = () => {
    if (nc.info?.server_id !== broker.serverId || nc.isClosed() || nc.isDraining() || nc.info?.cluster || nc.info?.connect_urls?.length
      || nc.info?.headers !== true || !finite(nc.info.client_id) || !finite(nc.info.max_payload)) {
      throw new ChannelTagStoreUnavailable("standalone broker session unproved");
    }
    return { client: nc.info.client_id, payload: nc.info.max_payload };
  };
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
export type RequestLogHistory = { snapshot: RegistrationSnapshot | undefined; points: RequestLogPoint[]; spent: number; rows: Map<string, RequestAllocation> };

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

function headerFor(bound: LogBinding, id: string, event: RequestLogEvent, previous?: RequestLogPoint) {
  const header = tagAppendHeaders(bound.stream, id, previous?.seq ?? 0, previous?.id);
  header.set(transitionHeader, encodeLogEvent(event));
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

function fits(bound: LogBinding, history: RequestLogHistory, point: RequestLogPoint, body: Uint8Array, header: string, keepControl: boolean) {
  const owed = [...history.rows.values()].reduce((sum, row) => sum + row.slots, 0);
  const slots = owed + (keepControl ? commonControlSlots : 0);
  const charge = body.byteLength + Buffer.byteLength(header) + bound.overhead;
  return tagRecordFits(bound.envelope, body.byteLength, Buffer.byteLength(header))
    && point.seq + slots <= bound.limits.maxMessages
    && history.spent + charge + slots * bound.maxCharge <= bound.limits.maxBytes;
}

function decodeMessage(bound: LogBinding, history: RequestLogHistory, message: StoredMsg) {
  const previous = history.points.at(-1), header = message.header;
  const id = header?.get("Nats-Msg-Id");
  const event = decodeLogEvent(header?.get(transitionHeader) ?? "");
  if (!id?.startsWith(`${bound.placement.incarnation}:`) || !isTagAttemptId(id.slice(bound.placement.incarnation.length + 1)) || !event
    || message.subject !== bound.subject || message.seq !== (previous?.seq ?? 0) + 1
    || history.points.some(point => point.id === id) || header?.toString() !== headerFor(bound, id, event, previous).toString()) {
    throw new Error("wrong native predecessor or transition header");
  }
  const snapshot = decodeRegistrationHead(message.data, bound.placement.space, message.seq);
  if (!snapshot?.indexProved || !Buffer.from(message.data).equals(Buffer.from(JSON.stringify(snapshot.head)))) throw new Error("invalid registration index or encoded head");
  const { head } = snapshot;
  if ((head as RegistrationHead & { incarnation?: unknown }).incarnation !== bound.placement.incarnation) throw new Error("wrong head incarnation");
  const point = pointFor(bound, head, id, message.data, header.toString(), previous);
  if (event.kind === "external" && !bound.proofs.witness.external(point, message.data)) throw new Error("unproved external fixture transition");
  if (!applyLogEvent(history.rows, history.snapshot?.head, head, event, message.seq, id, previous?.id, logDigest(message.data))
    || (event.kind === "registration" || event.kind === "control" || event.kind === "external" || event.kind === "save") && !requestRegFits(bound, head)
    || !fits(bound, history, point, message.data, header.toString(), event.kind === "registration" || event.kind === "genesis")) {
    throw new Error("invalid typed transition or reservation");
  }
  history.points.push(point);
  history.snapshot = snapshot;
  history.spent += message.data.byteLength + Buffer.byteLength(header.toString()) + bound.overhead;
}

export async function readRequestLog(bound: LogBinding): Promise<RequestLogHistory> {
  logTime(bound);
  const info = await inspectRequestLog(bound);
  const { first_seq, last_seq, messages, bytes } = info.state;
  if (first_seq !== 1 || messages !== last_seq || !finite(last_seq, bound.limits.maxMessages)) throw new ChannelTagStoreUnavailable("incomplete retained history");
  const history: RequestLogHistory = { points: [], spent: 0, rows: new Map(), snapshot: undefined };
  try {
    for (let seq = 1; seq <= last_seq; seq++) {
      const message = await bound.manager.streams.getMessage(bound.stream, { seq });
      if (!message) throw new Error("missing leader message");
      decodeMessage(bound, history, message);
    }
  } catch (cause) { throw new ChannelTagStoreUnavailable("invalid retained history transition", cause); }
  const latest = await inspectRequestLog(bound);
  logTime(bound);
  if (latest.state.first_seq !== 1 || latest.state.messages !== messages || latest.state.last_seq !== last_seq
    || latest.state.bytes !== bytes || history.spent !== bytes
    || !bound.proofs.witness.check(history.points, bound.epoch)) throw new ChannelTagStoreUnavailable("checkpoint cannot prove current history through possible suffix");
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
  if ((event.kind === "registration" || event.kind === "control") && !requestRegFits(bound, head)) return "unavailable";
  if (!fits(bound, { ...history, rows }, point, body, encodedHeader, event.kind === "registration" || event.kind === "genesis")) return "unavailable";
  logTime(bound);
  const kind = event.kind === "terminal" && history.rows.get(event.ref)?.recovery ? "abort" : event.kind;
  const result = await bound.proofs.authority.accept({ kind, epoch: bound.epoch, at: head.now,
    floor: liveFloor(head) ?? head.floor, row, checked }, async (): Promise<ChannelTagAppendResult> => {
    if (admitted && !admitted()) return "unavailable";
    if (!bound.proofs.witness.begin(previous ?? null, point)) return "unknown";
    let ack;
    try { ack = await bound.manager.jetstream().publish(bound.subject, body, { headers: header, retries: 1 }); }
    catch (error) {
      if (isCasLoss(error) || error instanceof JetStreamApiError && error.code === 10070) {
        bound.proofs.witness.settle(point, "excluded");
        return "moved";
      }
      return "unknown";
    }
    if (ack.duplicate || ack.stream !== bound.stream || ack.seq !== point.seq) return "unknown";
    bound.proofs.witness.settle(point, "landed");
    return "landed";
  });
  return result === "authority" ? "unavailable" : result;
}

export async function provisionRequestLog(options: RequestLogConnection, head: RegistrationHead, limits: RequestLogLimits) {
  const connection = await connectLog(options);
  if ((head as RegistrationHead & { incarnation?: unknown }).incarnation !== connection.placement.incarnation
    || head.space !== connection.placement.space || !applyLogEvent(new Map(), undefined, head,
      { kind: "genesis", epoch: connection.epoch }, 1, connection.placement.incarnation, undefined, "")) {
    throw new ChannelTagStoreUnavailable("invalid first-use genesis");
  }
  if (!decodeRegistrationHead(Buffer.from(JSON.stringify(head)), head.space, 1)?.indexProved) throw new ChannelTagStoreUnavailable("invalid first-use genesis");
  boundEnvelope(connection, limits);
  if (!options.proofs.witness.claim(connection.placement)) throw new ChannelTagStoreUnavailable("independent first-use claim unproved");
  try {
    await connection.manager.streams.info(connection.stream);
    throw new Error("placement already exists");
  } catch (error) {
    if (!(error instanceof JetStreamApiError) || error.code !== JetStreamApiCodes.StreamNotFound) {
      throw new ChannelTagStoreUnavailable("cannot establish first-use placement", error);
    }
  }
  const info = await connection.manager.streams.add(configFor(connection.placement, limits));
  const bound = bindLog(connection, info, info.created);
  if (info.state.last_seq !== 0 || info.state.messages !== 0 || await appendRequestLog(bound, {
    snapshot: undefined, points: [], rows: new Map(), spent: 0,
  }, head, { kind: "genesis", epoch: bound.epoch }) !== "landed") throw new ChannelTagStoreUnavailable("first-use genesis acknowledgement unproved");
  await readRequestLog(bound);
  return info.created;
}

function requestRegFits(bound: LogBinding, head: RegistrationHead) {
  // The byte reservation covers retained messages; this bound covers growth of every full-head copy.
  const pending = Object.values(head.registrations).filter(row => row.terminal === undefined && row.stop === undefined).length;
  const growth = 128 + pending * (channelTagTerminalGrowth + (tagPolicyRevision(rawTagPolicy(head))?.length ?? 0));
  const future = Buffer.byteLength(JSON.stringify(head)) + growth;
  const marker = { kind: "prepare", epoch: Number.MAX_SAFE_INTEGER, ref: "x".repeat(36), terminalId: "x".repeat(36), digest: "x".repeat(64) } as const;
  const id = `${bound.placement.incarnation}:${"x".repeat(36)}`;
  const header = tagAppendHeaders(bound.stream, id, bound.limits.maxMessages, id);
  header.set(transitionHeader, encodeLogEvent(marker));
  return tagRecordFits(bound.envelope, future, Buffer.byteLength(header.toString()));
}
