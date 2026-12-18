import { isDeepStrictEqual } from "node:util";
import { AUTHORITY_STORE_IMMUTABLE_FLAGS, assertStoreShape, isCasLoss, observeBrokerConnectionIdentity } from "@cotal-ai/core";
import {
  DiscardPolicy, JetStreamApiCodes, PersistMode, PubHeaders, RetentionPolicy, StorageType, jetstreamManager,
  type StreamInfo, type StoredMsg,
} from "@nats-io/jetstream";
import type { NatsConnection } from "@nats-io/transport-node";
import { isTagAttemptId, tagAppendHeaders } from "./tag-store-broker.js";
import { tagRecordFits } from "./tag-store-head.js";
import { positiveInteger } from "./tag-store-records.js";
import { applyJoinEvent, digest, encode, genesisState, reserveSlots, validRevision, type JoinState, type RecordEvent } from "./channel-tag-join-records.js";
import type { JoinPlacement, JoinPoint, JoinProofs } from "./channel-tag-join-proof.js";

const stream = "JOIN_FIXTURE";
const subject = "$KV.join_fixture.entry.v1";
const fileOverhead = Buffer.byteLength(subject) + 34;
// Every recovery-only body contains only UUIDs, bounded integers/revisions and fixed field names.
const controlBodyLimit = 1024;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export type JoinBroker = Awaited<ReturnType<typeof bindJoinBroker>>;
export type JoinHistory = { state: JoinState; points: JoinPoint[]; spent: number };
export type AppendStatus = "landed" | "collision" | "unresolved";

function shape(placement: JoinPlacement) {
  return { ...AUTHORITY_STORE_IMMUTABLE_FLAGS, name: stream, storage: StorageType.File,
    retention: RetentionPolicy.Limits, discard: DiscardPolicy.New, max_age: 0, allow_direct: false,
    max_msgs: placement.maxMessages, max_bytes: placement.maxBytes, duplicate_window: placement.duplicateWindow,
    max_msg_size: placement.maxMessageSize, max_msgs_per_subject: -1, num_replicas: 1 };
}

function verifyStream(placement: JoinPlacement, info: StreamInfo) {
  const { config } = info;
  try { assertStoreShape(config as unknown as Record<string, unknown>, shape(placement), stream, "private join fixture"); }
  catch (cause) { throw new Error("join-placement: stream configuration changed", { cause }); }
  if (!info.created || !isDeepStrictEqual(config.subjects, [subject]) || config.metadata?.join_fixture !== placement.genesis
    || config.allow_msg_ttl || config.allow_msg_schedules || config.allow_msg_counter || config.allow_atomic || config.allow_batched
    || config.sealed || config.no_ack || config.mirror || config.sources?.length || config.subject_transform || config.republish
    || config.first_seq && config.first_seq !== 1 || config.persist_mode && config.persist_mode !== PersistMode.Default)
    throw new Error("join-placement: unsupported retained placement");
}

export async function bindJoinBroker(nc: NatsConnection, placement: JoinPlacement, proofs: JoinProofs, first: boolean) {
  const { authority, witness } = proofs;
  if (!authority || !authority.read()) throw new Error("join-epoch: independent writer epoch required");
  if (!witness) throw new Error("join-checkpoint: independent witness required");
  placement = Object.freeze({ ...placement });
  if (!isTagAttemptId(placement.genesis) || !validRevision(placement.revision) || !validLimits(placement) || !authority.budget(placement))
    throw new Error("join-placement: invalid or unproved dedicated capacity");
  const session = () => {
    const info = nc.info;
    if (nc.isClosed() || nc.isDraining() || !info?.server_id || !positiveInteger(info.client_id) || !positiveInteger(info.max_payload)
      || info.cluster || info.connect_urls?.length || info.headers !== true)
      throw new Error("join-placement: expected a standalone broker session with native headers");
    return { server: info.server_id, client: info.client_id, payload: info.max_payload };
  };
  const boundSession = session();
  const limits = { subject, maxMessageSize: placement.maxMessageSize, maxPayload: boundSession.payload };
  const maxHeaders = tagAppendHeaders(stream, placement.genesis, placement.maxMessages, placement.genesis);
  if (!tagRecordFits(limits, controlBodyLimit, Buffer.byteLength(maxHeaders.toString())))
    throw new Error("join-placement: insufficient envelope for reserved controls");
  const checkSession = () => {
    if (!isDeepStrictEqual(session(), boundSession)) throw new Error("join-placement: connection changed");
  };
  const identity = await observeBrokerConnectionIdentity(nc, { user: placement.user, account: placement.account });
  if (identity.state !== "matched") throw new Error("join-placement: broker account/user unproved");
  const jsm = await jetstreamManager(nc);
  checkSession();
  const info = first ? await createStream(jsm, placement, witness) : await jsm.streams.info(stream).catch(placementUnavailable);
  checkSession();
  verifyStream(placement, info);
  const config = digest(Buffer.from(JSON.stringify([shape(placement), subject, placement.registrations, placement.revision])));
  return { jsm, placement, authority, witness, checkSession, limits, config, created: info.created, maxCharge: placement.maxMessageSize + fileOverhead };
}

function validLimits(p: JoinPlacement) {
  return positiveInteger(p.maxMessages) && p.maxMessages <= 128 && positiveInteger(p.registrations) && p.registrations <= p.maxMessages
    && positiveInteger(p.maxMessageSize) && p.maxMessageSize <= 262_144 && positiveInteger(p.maxBytes) && positiveInteger(p.duplicateWindow);
}

function placementUnavailable(cause: unknown): never { throw new Error("join-placement: pinned stream unavailable", { cause }); }

async function createStream(jsm: Awaited<ReturnType<typeof jetstreamManager>>, p: JoinPlacement, witness: NonNullable<JoinProofs["witness"]>) {
  if (!witness.claim(p)) throw new Error("join-first-use: independent first-use claim unavailable");
  try { await jsm.streams.info(stream); }
  catch (error) {
    if ((error as { code?: number }).code === JetStreamApiCodes.StreamNotFound) {
      const created = await jsm.streams.add({ ...shape(p), subjects: [subject], metadata: { join_fixture: p.genesis } });
      if (created.state.messages === 0 && created.state.last_seq === 0) return created;
    }
    throw new Error("join-first-use: could not establish empty placement", { cause: error });
  }
  throw new Error("join-first-use: placement already exists");
}

function headerFor(id: string, previous: JoinPoint | null) { return tagAppendHeaders(stream, id, previous?.seq ?? 0, previous?.id); }

export function joinFits(bound: JoinBroker, event: RecordEvent, id: string, previous: JoinPoint | null) {
  return tagRecordFits(bound.limits, encode(event).byteLength, Buffer.byteLength(headerFor(id, previous).toString()));
}

function nextPoint(bound: JoinBroker, state: JoinState, event: RecordEvent, body: Uint8Array, id: string, previous: JoinPoint | null): JoinPoint {
  const changes = event.kind === "terminal" && event.outcome.kind === "stored";
  return Object.freeze({ account: bound.placement.account, stream, created: bound.created, genesis: bound.placement.genesis, config: bound.config,
    seq: (previous?.seq ?? 0) + 1, id, digest: digest(Buffer.from(JSON.stringify([previous?.digest ?? null, id, digest(body)]))),
    revision: changes ? event.outcome.revision : state.revision, auditSeq: state.auditSeq + (changes ? event.audit.length : 0), floor: 0 });
}

function readEvent(msg: StoredMsg, previous: JoinPoint | null, seq: number): { id: string; event: RecordEvent; bytes: number } {
  const id = msg.header?.get(PubHeaders.MsgIdHdr);
  if (!isTagAttemptId(id) || id === previous?.id || msg.seq !== seq || msg.subject !== subject
    || msg.header?.toString() !== headerFor(id, previous).toString()) throw new Error("join-history: wrong native coordinates");
  const text = decoder.decode(msg.data);
  const event = JSON.parse(text) as RecordEvent;
  if (!event || typeof event !== "object" || Array.isArray(event) || JSON.stringify(event) !== text)
    throw new Error("join-history: unsupported record encoding");
  return { id, event, bytes: msg.data.byteLength + Buffer.byteLength(msg.header.toString()) + fileOverhead };
}

function capacity(bound: JoinBroker, state: JoinState, position: number, spent: number) {
  const owed = [...state.registrations.values()].reduce((sum, row) => sum + row.slots, 0);
  return position + owed <= bound.placement.maxMessages && spent + owed * bound.maxCharge <= bound.placement.maxBytes;
}

export async function readJoinHistory(bound: JoinBroker, epoch: number): Promise<JoinHistory> {
  const { jsm, placement } = bound;
  bound.checkSession();
  const info = await jsm.streams.info(stream).catch(placementUnavailable);
  verifyStream(placement, info);
  const { first_seq, last_seq, messages, bytes } = info.state;
  if (info.created !== bound.created || first_seq !== 1 || !positiveInteger(last_seq) || last_seq !== messages || last_seq > placement.maxMessages)
    throw new Error("join-history: missing or unsupported retained prefix");
  const state = genesisState(placement), points: JoinPoint[] = [];
  let spent = 0;
  for (let seq = 1; seq <= last_seq; seq++) {
    try {
      const msg = await jsm.streams.getMessage(stream, { seq });
      if (!msg) throw new Error("missing sequence");
      const previous = points.at(-1) ?? null;
      const { id, event, bytes } = readEvent(msg, previous, seq);
      if (points.some(point => point.id === id) || !joinFits(bound, event, id, previous)) throw new Error("reused ID or unfit message");
      const point = nextPoint(bound, state, event, msg.data, id, previous);
      applyJoinEvent(state, event, point, previous, placement);
      points.push(point);
      spent += bytes;
      if (!capacity(bound, state, seq, spent)) throw new Error("reservation violated");
    } catch (cause) { throw new Error("join-history: incomplete or invalid retained prefix", { cause }); }
  }
  bound.checkSession();
  const current = await jsm.streams.info(stream).catch(placementUnavailable);
  verifyStream(placement, current);
  bound.checkSession();
  if (current.created !== bound.created || !isDeepStrictEqual(current.state, info.state) || spent !== bytes)
    throw new Error("join-history: leader position or retained spend changed during read");
  if (!bound.authority.read(epoch)) throw new Error("join-epoch: writer epoch unproved");
  if (!bound.witness.check(points, epoch)) throw new Error("join-checkpoint: cannot prove continuity through possible suffix");
  return { state, points, spent };
}

export function roomForRegistration(bound: JoinBroker, history: JoinHistory, event: RecordEvent, id: string) {
  const header = headerFor(id, history.points.at(-1)!);
  const charge = encode(event).byteLength + Buffer.byteLength(header.toString()) + fileOverhead;
  return capacity(bound, history.state, history.points.length + 1 + reserveSlots, history.spent + charge + reserveSlots * bound.maxCharge);
}

export async function appendJoin(bound: JoinBroker, history: JoinHistory, event: RecordEvent, id: string): Promise<AppendStatus> {
  const previous = history.points.at(-1) ?? null, body = encode(event), header = headerFor(id, previous);
  if (!joinFits(bound, event, id, previous)) throw new Error("join-placement: append exceeds the publish/readback bound");
  const point = nextPoint(bound, history.state, event, body, id, previous);
  applyJoinEvent(history.state, event, point, previous, bound.placement);
  if (!capacity(bound, history.state, point.seq, history.spent + body.byteLength + Buffer.byteLength(header.toString()) + fileOverhead))
    throw new Error("join-placement: append would spend reserved capacity");
  bound.checkSession();
  if (!bound.witness.begin(previous, point)) return "unresolved";
  let ack;
  try {
    ack = await bound.jsm.jetstream().publish(subject, body, { headers: header, retries: 1 });
  } catch (error) {
    if (isCasLoss(error)) {
      bound.witness.settle(point, "excluded");
      return "collision";
    }
    return "unresolved";
  }
  if (!ack.duplicate && ack.stream === stream && ack.seq === point.seq) {
    bound.witness.settle(point, "landed");
    return "landed";
  }
  return "unresolved";
}
