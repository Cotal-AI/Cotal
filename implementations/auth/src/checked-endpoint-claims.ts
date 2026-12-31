import { DiscardPolicy, JetStreamApiError, RetentionPolicy, StorageType, type JetStreamManager, type StreamConfig } from "@nats-io/jetstream";
import {
  assertCheckedEndpointTime, checkedEndpointIssuedAt, checkedEndpointUnavailable, checkedHandoffDigest, checkedOutcomeUnknown, CHECKED_ENDPOINT_CLOCK_MS,
  CHECKED_ENDPOINT_RETENTION_MS, contractDigest, EpEnvelopeError, isCasLoss, isContractDigest,
  AUTHORITY_STORE_IMMUTABLE_FLAGS, assertStoreShape, epAuthBucket, type CheckedEndpointHandoff,
} from "@cotal-ai/core";
import { MAX_CHECKED_ENDPOINT_PENDING } from "./checked-endpoint-ingress.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const MAX_CLAIM_MESSAGES = 8_192;
// Checking capacity and publishing are separate. Every open call could see the last room below
// this margin together, so leave space for both its reservation and its consumption.
export const CHECKED_CLAIM_RESERVE_MARGIN = 2 * MAX_CHECKED_ENDPOINT_PENDING;

export function checkedClaimStoreConfig(space: string): Partial<StreamConfig> {
  const bucket = `${epAuthBucket(space)}_checked`;
  return { name: `KV_${bucket}`, subjects: [`$KV.${bucket}.*`], storage: StorageType.File, retention: RetentionPolicy.Limits,
    discard: DiscardPolicy.New, max_msgs: MAX_CLAIM_MESSAGES, max_age: 0, max_msgs_per_subject: -1, max_bytes: -1, allow_direct: false,
    allow_msg_ttl: true, ...AUTHORITY_STORE_IMMUTABLE_FLAGS };
}

export function checkedClaimHistory(jsm: JetStreamManager, space: string, pin: { bucket: string; created: string }) {
  const { subjects, ...shape } = checkedClaimStoreConfig(space), name = `KV_${pin.bucket}`;
  if (shape.name !== name || !Number.isFinite(Date.parse(pin.created))) throw new Error("Checked claim history has no trusted stream pin.");
  let lastSeq = 0;
  const boot = Date.now(), started = performance.now();
  return async () => {
    const info = await jsm.streams.info(name);
    if (info.created !== pin.created || info.config.subjects?.length !== 1 || info.config.subjects[0] !== subjects?.[0] || info.state.last_seq < lastSeq)
      throw new Error("Checked claim history is unavailable.");
    assertStoreShape({ ...info.config }, shape, pin.bucket, "checked endpoint calls");
    lastSeq = info.state.last_seq;
    const now = Date.now(), elapsed = performance.now() - started;
    if (!Number.isSafeInteger(now) || Math.abs(now - boot - elapsed) > CHECKED_ENDPOINT_CLOCK_MS)
      throw new Error("Checked claim authority clock is unavailable.");
    return { now, canReserve: info.state.messages < MAX_CLAIM_MESSAGES - CHECKED_CLAIM_RESERVE_MARGIN };
  };
}

function identity({ caller, request }: CheckedEndpointHandoff) {
  const { space, account, caller: principal } = caller;
  const { endpoint, instanceId } = request.target;
  return [space, account, endpoint, instanceId, principal.owner, principal.actor, principal.uid, request.id];
}

function requestDigest({ caller, request }: CheckedEndpointHandoff): string {
  const { space, account, caller: { owner, actor, uid } } = caller;
  return contractDigest([space, account, owner, actor, uid, request]);
}

/** Host-only CAS operations; only authenticated receiver admission may call consume. */
export function checkedEndpointClaims(jsm: JetStreamManager, bucket: string, checkHistory: () => Promise<{ now: number; canReserve: boolean }>) {
  const stream = `KV_${bucket}`;

  async function write(binding: CheckedEndpointHandoff, state: "reserved" | "consumed", revision: number): Promise<void> {
    const { now, canReserve } = await checkHistory();
    assertCheckedEndpointTime(binding.request, now);
    if (!canReserve && state === "reserved") throw checkedEndpointUnavailable();
    const issuedAt = checkedEndpointIssuedAt(binding.request.id);
    // JetStream starts its TTL on acceptance. Account for the full permitted clock lead as well
    // as the authority decision's retention horizon, so a delayed write cannot shorten it.
    const ttl = `${Math.ceil((issuedAt + CHECKED_ENDPOINT_RETENTION_MS + CHECKED_ENDPOINT_CLOCK_MS - now) / 1000)}s`;
    const row = { v: 1, state, request: requestDigest(binding), handoff: checkedHandoffDigest(binding) };
    await jsm.jetstream().publish(`$KV.${bucket}.${contractDigest(identity(binding)).slice(7)}`, encoder.encode(JSON.stringify(row)),
      { expect: { streamName: stream, lastSubjectSequence: revision }, ttl });
  }

  async function read(binding: CheckedEndpointHandoff) {
    await checkHistory();
    const subject = `$KV.${bucket}.${contractDigest(identity(binding)).slice(7)}`;
    const msg = await jsm.streams.getMessage(stream, { last_by_subj: subject });
    if (msg === null) return undefined;
    if (msg.header?.get("KV-Operation") || msg.header?.get("Nats-Marker-Reason")) throw checkedOutcomeUnknown(binding.request.id);
    const row = JSON.parse(decoder.decode(msg.data));
    if (!row || typeof row !== "object" || Object.keys(row).sort().join() !== "handoff,request,state,v" || row.v !== 1 ||
      (row.state !== "reserved" && row.state !== "consumed") || !isContractDigest(row.request) || !isContractDigest(row.handoff))
      throw checkedOutcomeUnknown(binding.request.id);
    return { row, revision: msg.seq };
  }

  async function checkRepeat(binding: CheckedEndpointHandoff): Promise<void> {
    let message;
    try { message = await read(binding); }
    catch { throw checkedOutcomeUnknown(binding.request.id); }
    if (message === undefined) return;
    if (message.row.request !== requestDigest(binding))
      throw new EpEnvelopeError("conflict", `The request ID already names a different checked call. ${checkedOutcomeUnknown(binding.request.id).message}`, undefined, "unknown");
    throw checkedOutcomeUnknown(binding.request.id);
  }

  return {
    checkRepeat,
    async reserve(binding: CheckedEndpointHandoff): Promise<void> {
      try { await write(binding, "reserved", 0); }
      catch (error) {
        if (error instanceof EpEnvelopeError) throw error;
        // A broker store rejection for this exact limit leaves no reservation. A request or ACK
        // timeout, including one followed by a full stream, cannot establish that fact.
        if (error instanceof JetStreamApiError && error.code === 10077 && error.apiError().description === "maximum messages exceeded")
          throw checkedEndpointUnavailable();
        if (isCasLoss(error)) {
          const seen = await read(binding).catch(() => undefined);
          if (seen && seen.row.request !== requestDigest(binding))
            throw new EpEnvelopeError("conflict", `The request ID already names a different checked call. ${checkedOutcomeUnknown(binding.request.id).message}`, undefined, "unknown");
        }
        throw checkedOutcomeUnknown(binding.request.id);
      }
    },
    async consume(binding: CheckedEndpointHandoff): Promise<void> {
      try {
        const message = await read(binding);
        if (message === undefined) throw checkedOutcomeUnknown(binding.request.id);
        const { row, revision } = message;
        if (row.state !== "reserved" || row.request !== requestDigest(binding) || row.handoff !== checkedHandoffDigest(binding))
          throw checkedOutcomeUnknown(binding.request.id);
        await write(binding, "consumed", revision);
      } catch { throw checkedOutcomeUnknown(binding.request.id); }
    },
  };
}
