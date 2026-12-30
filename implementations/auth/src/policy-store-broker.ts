import { canonicalJson, isAccountNkey, isCasLoss, isUserNkey, observeBrokerConnectionIdentity } from "@cotal-ai/core";
import {
  DiscardPolicy, JetStreamApiCodes, JetStreamApiError, RetentionPolicy, StorageType, jetstreamManager,
  type StreamInfo,
} from "@nats-io/jetstream";
import type { NatsConnection } from "@nats-io/transport-node";
import { ChannelTagStoreUnavailable, standaloneBrokerSession, validatePinnedStream } from "./channel-tag-log-broker.js";
import { tagRecordFits } from "./tag-store-head.js";
import { policyDocumentLocator } from "./policy-change-document.js";
import { parsePolicyLifecycleRun, policyLifecycle, type PolicyLifecycleRun } from "./policy-lifecycle-run.js";
import { checkPolicyPieceRoom } from "./policy-document-bounds.js";
import { collectPolicyDocument, policyPieceRoom, withPolicyPieceRoom, type BoundedDocumentBytes } from "./policy-document-pieces.js";
import { POLICY_HEAD_CAPS } from "./channel-tag-policy-head.js";

export type PolicyStoreConnection = Readonly<{
  account: string; space: string; incarnation: string; nc: NatsConnection; user: string;
}>;
export type PolicyStorePins = Readonly<{ documents: string; runs: string }>;
export type PolicyStores = Awaited<ReturnType<typeof openPolicyStores>>;
export type DocumentPut = "stored" | "unproved" | "too-large";
export type DocumentRead = { status: "read"; documents: BoundedDocumentBytes } | { status: "unavailable" };
export type RunRead = { status: "read"; run: PolicyLifecycleRun; position: number } | { status: "none" } | { status: "unreadable"; position: number } | { status: "unavailable" };
export type RunPut = "stored" | "moved" | "unknown";

const NAME = /^[0-9a-f]{32}\.[0-9a-f]{32}\.[0-9a-f]{64}$/;
const SPACE = /^[A-Za-z0-9_-]+$/;
const decoder = new TextDecoder("utf-8", { fatal: true });
const encoder = new TextEncoder();
const absent = (error: unknown): boolean => error instanceof JetStreamApiError && error.code === JetStreamApiCodes.NoMessageFound;
const same = (left: Uint8Array, right: Uint8Array): boolean => Buffer.from(left).equals(Buffer.from(right));

function coordinates(space: string) {
  if (!SPACE.test(space)) throw new Error("PolicyStoreUnsupported: invalid space");
  const documents = `cotal_policy_documents_${space}`, runs = `cotal_policy_runs_${space}`;
  return {
    documents: { bucket: documents, stream: `KV_${documents}`, subject: `$KV.${documents}.>` },
    runs: { bucket: runs, stream: `KV_${runs}`, subject: `$KV.${runs}.>` },
  };
}

function common(name: string, subject: string, incarnation: string, maxMessageSize: number) {
  return { name, subjects: [subject], storage: StorageType.File, retention: RetentionPolicy.Limits, max_msgs: -1, max_bytes: -1,
    max_msg_size: maxMessageSize, max_age: 0, deny_delete: true, deny_purge: true, allow_rollup_hdrs: false, allow_direct: false,
    num_replicas: 1, metadata: { cotal_tag_incarnation: incarnation } };
}

function documentConfig(stream: string, subject: string, incarnation: string, maximum: number) {
  return { ...common(stream, subject, incarnation, maximum), discard: DiscardPolicy.New, max_msgs_per_subject: 1, discard_new_per_subject: true };
}

function runConfig(stream: string, subject: string, incarnation: string, maximum: number) {
  return { ...common(stream, subject, incarnation, maximum), discard: DiscardPolicy.Old, max_msgs_per_subject: 1, discard_new_per_subject: false };
}

async function connect(options: PolicyStoreConnection) {
  if (!isAccountNkey(options.account) || !isUserNkey(options.user) || !options.incarnation || !options.nc.info?.server_id
    || !Number.isSafeInteger(options.nc.info.max_payload) || (options.nc.info.max_payload ?? 0) < 1) {
    throw new Error("PolicyStoreAccountUnproved: invalid provisioned identity");
  }
  const identity = await observeBrokerConnectionIdentity(options.nc, { user: options.user, account: options.account });
  if (identity.state !== "matched") throw new Error("PolicyStoreAccountUnproved: cannot bind the broker account");
  const session = () => standaloneBrokerSession(options.nc, identity.serverId);
  const bound = session(), check = () => { const current = session(); if (current.server !== bound.server || current.client !== bound.client || current.payload !== bound.payload) throw new ChannelTagStoreUnavailable("broker connection changed"); };
  return { placement: Object.freeze({ account: options.account, space: options.space, incarnation: options.incarnation }),
    manager: await jetstreamManager(options.nc), nc: options.nc, coordinates: coordinates(options.space), maximum: bound.payload, check };
}

type Connection = Awaited<ReturnType<typeof connect>>;

async function streamAbsent(connection: Connection, stream: string): Promise<boolean> {
  try { await connection.manager.streams.info(stream); return false; }
  catch (error) {
    if (error instanceof JetStreamApiError && error.code === JetStreamApiCodes.StreamNotFound) return true;
    throw new Error("PolicyStoreUnavailable: cannot inspect placement", { cause: error });
  }
}

export async function provisionPolicyStores(options: PolicyStoreConnection): Promise<PolicyStorePins> {
  const connection = await connect(options), { documents, runs } = connection.coordinates;
  connection.check();
  if (!await streamAbsent(connection, documents.stream) || !await streamAbsent(connection, runs.stream)) throw new Error("PolicyStoreUnsupported: placement already exists");
  const documentInfo = await connection.manager.streams.add(documentConfig(documents.stream, documents.subject, options.incarnation, connection.maximum));
  if (documentInfo.state.messages !== 0 || documentInfo.state.last_seq !== 0) throw new ChannelTagStoreUnavailable("policy document placement was not empty at first use");
  const runInfo = await connection.manager.streams.add(runConfig(runs.stream, runs.subject, options.incarnation, connection.maximum));
  if (runInfo.state.messages !== 0 || runInfo.state.last_seq !== 0) throw new ChannelTagStoreUnavailable("policy run placement was not empty at first use");
  connection.check();
  return { documents: documentInfo.created, runs: runInfo.created };
}

export async function openPolicyStores(options: PolicyStoreConnection & { created: PolicyStorePins }) {
  if (!options.created.documents || !options.created.runs) throw new Error("PolicyStoreUnsupported: missing creation pin");
  const connection = await connect(options), { documents, runs } = connection.coordinates;
  let documentInfo: StreamInfo, runInfo: StreamInfo;
  try { documentInfo = await connection.manager.streams.info(documents.stream); runInfo = await connection.manager.streams.info(runs.stream); }
  catch (cause) { throw new ChannelTagStoreUnavailable("cannot open policy stores", cause); }
  const documentErrors = { replaced: "PolicyDocumentStoreReplaced: creation or incarnation changed", unsupported: "PolicyDocumentStoreUnsupported: stream configuration changed" };
  const runErrors = { replaced: "PolicyRunStoreReplaced: creation or incarnation changed", unsupported: "PolicyRunStoreUnsupported: stream configuration changed" };
  validatePinnedStream(documentInfo, options.created.documents, options.incarnation, documentConfig(documents.stream, documents.subject, options.incarnation, connection.maximum), documentErrors);
  validatePinnedStream(runInfo, options.created.runs, options.incarnation, runConfig(runs.stream, runs.subject, options.incarnation, connection.maximum), runErrors);
  const pieceRoom = policyPieceRoom(documents.subject.slice(0, -1), connection.maximum);
  checkPolicyPieceRoom(pieceRoom, options.space, options.incarnation, POLICY_HEAD_CAPS.cuts);
  const inspect = async (kind: "documents" | "runs") => {
    try { connection.check(); } catch (error) { if (error instanceof ChannelTagStoreUnavailable) return "unavailable" as const; throw error; }
    let info;
    try { info = await connection.manager.streams.info(kind === "documents" ? documents.stream : runs.stream); }
    catch { return "unavailable" as const; }
    if (kind === "documents") validatePinnedStream(info, options.created.documents, options.incarnation,
      documentConfig(documents.stream, documents.subject, options.incarnation, connection.maximum), documentErrors);
    else validatePinnedStream(info, options.created.runs, options.incarnation,
      runConfig(runs.stream, runs.subject, options.incarnation, connection.maximum), runErrors);
    return "available" as const;
  };
  const documentSubject = (name: string): string => {
    if (!NAME.test(name)) throw new Error("PolicyStoreUnsupported: malformed document name");
    return `${documents.subject.slice(0, -1)}${name}`;
  };
  const runSubject = (lifecycle: string): string => `${runs.subject.slice(0, -1)}${policyLifecycle(lifecycle)}`;
  const readMessage = async (stream: string, subject: string) => connection.manager.streams.getMessage(stream, { last_by_subj: subject });
  return {
    placement: connection.placement, created: options.created, maxDocumentSize: connection.maximum, pieceRoom,
    async putDocument(name: string, bytes: Uint8Array): Promise<DocumentPut> {
      const subject = documentSubject(name), parts = name.split("."), token = parts[1] ?? "", digest = parts[2] ?? "";
      if (policyDocumentLocator(token, bytes).sha256 !== digest) throw new Error("PolicyStoreUnsupported: document digest mismatch");
      if (!tagRecordFits({ subject, maxMessageSize: connection.maximum, maxPayload: connection.maximum }, bytes.byteLength, 0)) return "too-large";
      if (await inspect("documents") === "unavailable") return "unproved";
      try { await connection.manager.jetstream().publish(subject, bytes, { retries: 1 }); } catch { /* The leader read classifies the write. */ }
      try { const found = await readMessage(documents.stream, subject); return found && same(found.data, bytes) ? "stored" : "unproved"; }
      catch { return "unproved"; }
    },
    async readDocuments(names: readonly string[]): Promise<DocumentRead> {
      if (await inspect("documents") === "unavailable") return { status: "unavailable" };
      const found: Record<string, Uint8Array> = {};
      const readPiece = async (name: string) => {
        const subject = documentSubject(name);
        try { return (await readMessage(documents.stream, subject))?.data; }
        catch (error) { if (!absent(error)) throw error; return undefined; }
      };
      try { for (const name of names) await collectPolicyDocument(name, found, readPiece); }
      catch { return { status: "unavailable" }; }
      return { status: "read", documents: withPolicyPieceRoom(found, pieceRoom) };
    },
    async readRun(lifecycle: string): Promise<RunRead> {
      if (await inspect("runs") === "unavailable") return { status: "unavailable" };
      const subject = runSubject(lifecycle);
      try {
        const message = await readMessage(runs.stream, subject);
        if (!message) return { status: "none" };
        try {
          const run = parsePolicyLifecycleRun(JSON.parse(decoder.decode(message.data)));
          return run.lifecycle === lifecycle ? { status: "read", run, position: message.seq } : { status: "unreadable", position: message.seq };
        } catch { return { status: "unreadable", position: message.seq }; }
      } catch (error) { return absent(error) ? { status: "none" } : { status: "unavailable" }; }
    },
    async putRun(value: PolicyLifecycleRun, position: number, admitted?: () => boolean): Promise<RunPut> {
      const run = parsePolicyLifecycleRun(value), subject = runSubject(run.lifecycle), bytes = encoder.encode(canonicalJson(run));
      if (await inspect("runs") === "unavailable" || admitted?.() === false) return "unknown";
      try {
        const ack = await connection.manager.jetstream().publish(subject, bytes, { expect: { lastSubjectSequence: position }, retries: 1 });
        return ack.stream === runs.stream ? "stored" : "unknown";
      } catch (error) {
        if (isCasLoss(error)) return "moved";
        try { const found = await readMessage(runs.stream, subject); return found && same(found.data, bytes) ? "stored" : "unknown"; }
        catch { return "unknown"; }
      }
    },
  };
}
