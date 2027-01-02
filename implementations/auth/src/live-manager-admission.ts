import type { MsgHdrs } from "@nats-io/transport-node";
import type { KV } from "@nats-io/kv";
import {
  EpEnvelopeError, assertNonce, checkRequestSubjectAgreement, contractDigest, epRequestSubject, hasStoredOrigin, isCasLoss, isIssuedCaller, parseEndpointRequest, parseEpSubject, principalKey,
  statedPublisherConnection,
  type EpCaller, type EndpointRequest, type StatedPublisherConnection,
} from "@cotal-ai/core";
import type { ServiceLiveRights } from "./service-live-rights.js";
import { assertLiveRightsTarget, type LiveRightsTarget } from "./live-rights-records.js";

export type LiveManagerCommand = "live-spawn" | "live-run-start";
export const LIVE_MANAGER_INGRESS_COMMANDS = ["live-spawn", "live-run-start"] as const;

/** Host-only source backed by the isolated request account, never by data-account traffic. */
export interface LiveManagerAdmissionSource {
  /** Return a bounded, fresh observation of this exact subject from the dedicated request account. */
  read(subject: string): Promise<LiveManagerObservation | undefined>;
  serverIdFor(publisher: StatedPublisherConnection): Promise<string | undefined>;
}

type LiveManagerObservation = { subject: string; headers?: MsgHdrs; data: Uint8Array; admittedAtMonotonicMs: number };

const MAX_OBSERVED_CALLS = 256;
const OBSERVE_MS = 30_000;

/** Host-private handoff from the attributed Manager transport. The issuer does not add broker interest. */
export function observeLiveManagerIngress(space: string, dataAccount: string, serverIdFor: LiveManagerAdmissionSource["serverIdFor"]):
  LiveManagerAdmissionSource & { observe(message: LiveManagerObservation): void } {
  const observations = new Map<string, LiveManagerObservation>();
  return {
    read: async subject => {
      const observed = observations.get(subject);
      return observed && performance.now() - observed.admittedAtMonotonicMs <= OBSERVE_MS ? observed : undefined;
    },
    observe(message) {
      const { subject, headers, data, admittedAtMonotonicMs } = message;
      const now = performance.now();
      if (hasStoredOrigin(headers) || !Number.isFinite(admittedAtMonotonicMs) || admittedAtMonotonicMs > now || now - admittedAtMonotonicMs > OBSERVE_MS) return;
      const from = statedPublisherConnection(headers, dataAccount);
      const parsed = liveManagerRequest(space, subject);
      if (!from || !parsed || from.principal !== principalKey(parsed.caller.owner, parsed.caller.actor).key) return;
      for (const [seen, row] of observations) if (now - row.admittedAtMonotonicMs > OBSERVE_MS) observations.delete(seen);
      if (observations.size < MAX_OBSERVED_CALLS && !observations.has(subject))
        observations.set(subject, { subject, headers, data: data.slice(), admittedAtMonotonicMs });
    },
    serverIdFor,
  };
}

const denied = (message: string) => new EpEnvelopeError("permission-denied", message, undefined, "not-executed");
const unavailable = () => new EpEnvelopeError("unavailable", "The dedicated request's current authority could not be verified.", undefined, "not-executed");

/** Receiver deduplication is separate from the issuer's one-time admission claim. */
export async function claimManagerIngressNonce(claims: Pick<KV, "create">, space: string, target: LiveRightsTarget, nonce: string): Promise<"claimed" | "used" | "unavailable"> {
  try {
    assertLiveRightsTarget(target);
    assertNonce(nonce);
    if (target.space !== space) return "unavailable";
    const key = `liverecv.${target.lifecycleUid}.${contractDigest([space, target.owner, target.actor, nonce]).slice(7)}`;
    await claims.create(key, new TextEncoder().encode(JSON.stringify({ v: 1, recordedAt: Date.now() })));
    return "claimed";
  } catch (error) { return isCasLoss(error) ? "used" : "unavailable"; }
}

export function liveManagerRequest(space: string, subject: string, command?: LiveManagerCommand) {
  const parsed = parseEpSubject(subject);
  if (!parsed || parsed.plane !== "request" || parsed.endpoint !== "manager" || parsed.route !== "one" || parsed.target !== null ||
      (parsed.command !== "live-spawn" && parsed.command !== "live-run-start") || (command !== undefined && parsed.command !== command))
    return undefined;
  const { caller, nonce } = parsed;
  try { return epRequestSubject(space, { route: { mode: "one" }, endpoint: "manager", command: parsed.command, caller, nonce }) === subject ? parsed : undefined; }
  catch { return undefined; }
}

export function makeLiveManagerAdmission(space: string, dataAccount: string, source: LiveManagerAdmissionSource,
  rights: Pick<ServiceLiveRights, "resolveLiveRightsCaller" | "readLiveCapability">, claims: Pick<KV, "create">) {
  return async (command: LiveManagerCommand, subject: string, owner: string): Promise<{
    caller: EpCaller; request: EndpointRequest; recheck(): Promise<void>; claim(): Promise<void>;
  }> => {
    const request = liveManagerRequest(space, subject, command);
    if (!request || request.caller.owner !== owner) throw denied("This request does not name this manager's dedicated ingress.");
    const { caller, nonce } = request;
    const observation = await source.read(subject);
    const publisher = observation?.subject === subject ? statedPublisherConnection(observation.headers, dataAccount) : undefined;
    if (!observation || !publisher || publisher.principal !== principalKey(caller.owner, caller.actor).key)
      throw denied("The dedicated request was not observed on its attributed ingress.");
    let envelope: EndpointRequest;
    try {
      envelope = parseEndpointRequest(JSON.parse(new TextDecoder().decode(observation.data)));
      checkRequestSubjectAgreement(envelope, request);
      if (!envelope.replyExpected || envelope.deadlineMs === undefined) throw denied("A dedicated operation requires a bounded call.");
    } catch { throw denied("The dedicated request does not match its observed envelope."); }
    const observedAt = observation.admittedAtMonotonicMs;
    const now = performance.now();
    if (!Number.isFinite(observedAt) || observedAt < 0 || observedAt > now) throw unavailable();
    const deadline = observedAt + Math.min(envelope.deadlineMs ?? 5_000, OBSERVE_MS);
    const serverId = await source.serverIdFor(publisher);
    if (!serverId) throw unavailable();
    const coordinates = { owner: caller.owner, actor: caller.actor, serverId, cid: publisher.cid, mediatedManagerIngress: true as const,
      ...(isIssuedCaller(caller) ? { generation: caller.generation } : {}) };
    const recheck = async () => {
      if (performance.now() >= deadline) throw new EpEnvelopeError("deadline-exceeded", "The observed dedicated request expired.", undefined, "not-executed");
      const target = await rights.resolveLiveRightsCaller(coordinates);
      if (target.space !== space || target.owner !== caller.owner || target.actor !== caller.actor || target.lifecycleUid !== caller.uid)
        throw denied("The dedicated request's caller lifecycle ended.");
      const decision = await rights.readLiveCapability(target, command === "live-spawn" ? "spawn" : "run");
      if (performance.now() >= deadline) throw new EpEnvelopeError("deadline-exceeded", "The observed dedicated request expired.", undefined, "not-executed");
      if (decision.decision === "denied") throw denied("The caller's current right does not permit this request.");
      if (decision.decision !== "allowed") throw unavailable();
    };
    await recheck();
    return { caller, request: envelope, recheck, claim: async () => {
      const key = `liveclaim.${caller.uid}.${contractDigest([space, owner, caller.actor, nonce]).slice(7)}`;
      try { await claims.create(key, new TextEncoder().encode(JSON.stringify({ v: 1, subject, recordedAt: Date.now() }))); }
      catch (error) {
        if (isCasLoss(error)) throw new EpEnvelopeError("conflict", "The dedicated request was already claimed.", undefined, "not-executed");
        throw unavailable();
      }
    } };
  };
}

export type LiveManagerAdmission = ReturnType<typeof makeLiveManagerAdmission>;
