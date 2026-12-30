import { Kvm } from "@nats-io/kv";
import { jetstream, jetstreamManager } from "@nats-io/jetstream";
import {
  acceptedReadGrant, assertGeneration, assertIssuedStoreConfig, DEFAULT_SERVER, dialerFor, EP_UNBOUND_CALLER_AUTHORITY, EpEnvelopeError, epRequestSubject, isDerivedOwner, parseEpSubject, RUN_DRIVER_CURRENT_GRANT_COMMANDS, RUN_WRITE_COMMANDS,
  isIssuedCaller, issuedBucket, issuedPermitsSubject, mintCreds, mintLifecycleUid, newIdentity, openIssuedStore, parseActorLedgerSource,
  parseRemoteManagerCapabilityAuthorizationResult,
  resolveAuthProvider, standaloneConnectOpts, type EpCommandDef, type EpServeContext, type IssuedBinding,
  type IssuedCaller, type ManagerGrantDecision, type ManagerGrantPolicy, type RemoteManagerCapabilityAuthorizationRequest, type RemoteManagerCapabilityDecision, type SpaceAuth,
  type RemoteManagerAuthorityMaterial, type RemoteManagerAuthorityRequest,
} from "@cotal-ai/core";
import { findMesh, userAuthStateDir } from "@cotal-ai/workspace";
import { servedRequestSubject } from "./run-hosting.js";
import { withTimeout } from "./manager-timeout.js";
import type { ManagerConfig } from "./manager-config.js";
import { publicIdentities, type RemoteManagerIdentityState } from "./remote-authority.js";
import { liveManagerEffectCheck } from "./live-ingress.js";

type CheckedPolicy = Exclude<ManagerGrantPolicy, "existing">;
type GrantDecision = ManagerGrantDecision | Extract<RemoteManagerCapabilityDecision, { decision: "outside-managed-scope" }>;
export type ManagerGrantReader = (policy: CheckedPolicy, ctx: EpServeContext, budgetMs: number) => GrantDecision | Promise<GrantDecision>;
const MAX_CONCURRENT_ISSUED_LOOKUPS = 16;
const ACCEPTED_TOKEN_LENGTH = 32;
const MAX_GRANT_LOOKUP_MS = 2_000;

function currentGrantDeadline(ctx: EpServeContext): number {
  return (ctx.receivedAtMonotonicMs ?? performance.now()) + Math.min(ctx.request.deadlineMs ?? MAX_GRANT_LOOKUP_MS, MAX_GRANT_LOOKUP_MS);
}

/** Use the registry's read-only profile; the Manager needs no issuance-write authority for this check. */
async function localIssuedBinding(config: Readonly<ManagerConfig>, auth: SpaceAuth, caller: IssuedCaller, subject: string, budgetMs: number): Promise<IssuedBinding> {
  const { space, servers = DEFAULT_SERVER } = config;
  const tls = findMesh(space)?.tlsRequired === true || /^(?:tls|wss):\/\//i.test(servers);
  const creds = await mintCreds(auth, newIdentity(), "registry-reader", { expiresInSeconds: 30 });
  const nc = await dialerFor(servers)({ servers, ...standaloneConnectOpts({ creds, tls }), reconnect: false, timeout: budgetMs });
  try {
    const bucket = issuedBucket(space);
    const jsm = await jetstreamManager(nc, { checkAPI: false, timeout: budgetMs });
    assertIssuedStoreConfig((await jsm.streams.info(`KV_${bucket}`)).config, space, bucket);
    const store = openIssuedStore(await new Kvm(jetstream(nc, { checkAPI: false, timeout: budgetMs })).open(bucket), jsm, space);
    const { evidence } = await store.observe({ ...caller, space });
    const source = evidence.sources.length === 1 ? parseActorLedgerSource(evidence.sources[0]!) : undefined;
    if (source?.owner !== caller.owner || source.actor !== caller.actor || source.lifecycleUid !== caller.uid ||
        evidence.sources[0]!.space !== space || !issuedPermitsSubject(evidence.permissions.publish, subject))
      throw new EpEnvelopeError("permission-denied", "the issued caller does not authorize this request", undefined, "not-executed");
    const publish = evidence.permissions.publish.allow;
    const prefix = acceptedReadGrant(space, "0".repeat(ACCEPTED_TOKEN_LENGTH)).slice(0, -ACCEPTED_TOKEN_LENGTH);
    const reads = publish.mode === "patterns" ? publish.patterns.filter(row => row.startsWith(prefix)) : [];
    if (reads.length !== 1) throw new Error("the issuance does not name one accepted row");
    return { generation: caller.generation, acceptedToken: assertGeneration(reads[0]!.slice(prefix.length)) };
  } finally {
    await nc.close();
  }
}

export function localManagerGrantReader(config: Readonly<ManagerConfig>, auth: SpaceAuth): ManagerGrantReader {
  const provider = resolveAuthProvider();
  const dir = userAuthStateDir(config.workspaceRoot, config.space);
  let issuedLookupInFlight = 0;
  return async (policy, ctx, budgetMs) => {
    const deadline = performance.now() + budgetMs;
    if (!provider.decideCurrentManagerGrant) return { decision: "unavailable" };
    if (!isDerivedOwner(ctx.subject.caller.owner)) return { decision: "denied" };
    const subject = ctx.requestSubject ?? servedRequestSubject(config.space, ctx);
    const caller = ctx.subject.caller;
    const query = { space: config.space, instanceId: ctx.identity.instanceId, subject, policy, deployerAvailable: true };
    if (!isIssuedCaller(caller)) return provider.decideCurrentManagerGrant(dir, query, { deadline });
    if (issuedLookupInFlight >= MAX_CONCURRENT_ISSUED_LOOKUPS) return { decision: "unavailable" };
    issuedLookupInFlight++;
    try {
      const issued = await localIssuedBinding(config, auth, caller, subject, budgetMs);
      return await provider.decideCurrentManagerGrant(dir, { ...query, issued }, { deadline });
    } finally {
      issuedLookupInFlight--;
    }
  };
}

/** Prove the existing wake permission for a missing seat without dispatching a wake. */
export async function mayReadDroppedSeatReason(read: ManagerGrantReader, space: string, ctx: EpServeContext, owner: string): Promise<boolean> {
  const { caller, nonce } = ctx.subject;
  // An inspect request permits a read; only issued evidence can prove the separate wake rail.
  if (!isIssuedCaller(caller)) return false;
  const requestSubject = epRequestSubject(space, {
    endpoint: ctx.identity.endpoint, command: "wake", route: { mode: "inst", instanceId: ctx.identity.instanceId },
    target: { mode: caller.owner === owner ? "owner" : "any", tOwner: owner }, caller, nonce,
  });
  const subject = parseEpSubject(requestSubject);
  if (subject?.plane !== "request") return false;
  const deadline = currentGrantDeadline(ctx);
  const remaining = Math.ceil(deadline - performance.now());
  if (remaining <= 0) return false;
  const result = await withTimeout(Promise.resolve(read("current-grant", { ...ctx, subject, requestSubject }, remaining)),
    remaining, "current wake grant lookup timed out");
  return performance.now() < deadline && result.decision === "allowed";
}

const runWrites: ReadonlySet<string> = new Set(RUN_WRITE_COMMANDS);
const runDriverCommands: ReadonlySet<string> = new Set(RUN_DRIVER_CURRENT_GRANT_COMMANDS);
const addressedRunAnswers = new WeakSet<EpServeContext>();

export function requiresAddressedRunAnswer(ctx: EpServeContext): boolean {
  return addressedRunAnswers.has(ctx);
}

export function assertRunAmendGrant(ctx: EpServeContext): void {
  if (requiresAddressedRunAnswer(ctx))
    throw new EpEnvelopeError("permission-denied", "amending a settled pause requires current run authority", undefined, "not-executed");
}

export function managerCapabilityActivationConfirmed(offer: RemoteManagerAuthorityRequest, reply: RemoteManagerAuthorityMaterial, owner: string): boolean {
  return offer.operation === "activate" && offer.managerCapabilityAuthorizationVersion === 1 &&
    reply.v === 1 && reply.kind === offer.kind && reply.operation === offer.operation && reply.managerCapabilityAuthorizationVersion === 1 &&
    reply.space === offer.space && reply.actor === offer.actor && reply.owner === owner && reply.requestId === offer.requestId &&
    reply.instanceId === offer.instanceId && reply.lifecycleUid === offer.managerLifecycleUid;
}

export function hostedManagerGrantReader(opts: {
  state: RemoteManagerIdentityState;
  actor: string;
  owner: string;
  accountPublicKey: string;
  registrationProof: string;
  request: (request: RemoteManagerCapabilityAuthorizationRequest, signal: AbortSignal, budgetMs: number) => Promise<unknown>;
}): ManagerGrantReader {
  const { state, actor, owner, accountPublicKey, registrationProof } = opts;
  const identities = publicIdentities(state);
  let inFlight = 0;
  return async (_policy, ctx, budgetMs) => {
    if (inFlight >= MAX_CONCURRENT_ISSUED_LOOKUPS || ctx.requestSubject === undefined || ctx.identity.instanceId !== state.instanceId)
      return { decision: "unavailable" };
    const request: RemoteManagerCapabilityAuthorizationRequest = {
      v: 1, kind: "manager-capability-authorization", space: state.space, actor,
      instanceId: state.instanceId, managerLifecycleUid: state.lifecycleUid, requestId: mintLifecycleUid(),
      registrationProof, identities, accountPublicKey, serveEpoch: ctx.identity.epoch, subject: ctx.requestSubject,
    };
    inFlight++;
    try {
      const result = await opts.request(request, AbortSignal.timeout(budgetMs), budgetMs);
      return parseRemoteManagerCapabilityAuthorizationResult(result, request, owner);
    } finally { inFlight--; }
  };
}

export function checkManagerGrants(
  defs: (EpCommandDef & { grantPolicy: ManagerGrantPolicy })[], read: ManagerGrantReader | undefined,
  spawnAdmin: WeakMap<EpServeContext, boolean>,
  resolveTarget: (target: { owner: string; actor: string }) => { lifecycleUid: string; mappingRevision: number } | undefined,
  hosted?: {
    hasRunEnrollment: (caller: EpServeContext["subject"]["caller"]) => boolean;
    hostsRunAnswerCaller: (caller: EpServeContext["subject"]["caller"]) => boolean;
  },
  requireReader = false,
  isOwnHelper?: (ctx: EpServeContext) => boolean,
): EpCommandDef[] {
  if (!read && !requireReader) return defs;
  return defs.map(def => {
    const { grantPolicy } = def;
    // The local Manager has no workflow host. Keep its existing unsupported-run replies.
    if (grantPolicy === "existing" || (!hosted && (grantPolicy === "run-read" || grantPolicy === "run-answer" || runWrites.has(def.command)))) return def;
    return { ...def, handler: async (ctx) => {
      if (liveManagerEffectCheck(ctx)) return def.handler(ctx);
      if (!read) throw new EpEnvelopeError("unavailable", "the current grant reader is unavailable", undefined, "not-executed");
      const deadline = currentGrantDeadline(ctx);
      const unavailable = () => new EpEnvelopeError("unavailable", "the current grant could not be verified within the request budget", undefined, "not-executed");
      const remaining = Math.ceil(deadline - performance.now());
      if (remaining <= 0) throw unavailable();
      let result: GrantDecision;
      try {
        result = await withTimeout(Promise.resolve(read(grantPolicy, ctx, remaining)), remaining, "current grant lookup timed out");
      } catch (error) {
        if (error instanceof EpEnvelopeError && error.code === "permission-denied")
          throw new EpEnvelopeError(error.code, error.message, error.details, "not-executed");
        throw unavailable();
      }
      if (performance.now() >= deadline) throw unavailable();
      if (result?.decision === "denied") {
        if (result.retained === "own-helper" && def.command === "despawn" && isOwnHelper?.(ctx)) {
          const target = ctx.request.target!;
          const mapping = resolveTarget(target);
          if (mapping?.lifecycleUid !== target.lifecycleUid || (target.mappingRevision !== undefined && mapping.mappingRevision !== target.mappingRevision))
            throw new EpEnvelopeError("expired", "the helper changed during current-grant authorization", undefined, "not-executed");
          return def.handler(ctx);
        }
        if (result.retained === "addressed-answer" && grantPolicy === "run-answer" && hosted?.hostsRunAnswerCaller(ctx.subject.caller)) {
          addressedRunAnswers.add(ctx);
          return def.handler(ctx);
        }
        const { caller } = ctx.subject;
        const workflowRemedy = !isIssuedCaller(caller) && runDriverCommands.has(def.command)
          ? ". If this is a workflow request, there may be no record for this run's credential yet; restart or update the Manager that hosts the run"
          : "";
        const details = !isIssuedCaller(caller) && runWrites.has(def.command)
          ? [{ kind: EP_UNBOUND_CALLER_AUTHORITY, owner: caller.owner, actor: caller.actor, uid: caller.uid }] : undefined;
        throw new EpEnvelopeError("permission-denied", `the caller's current grant does not permit this request${workflowRemedy}`, details, "not-executed");
      }
      // These issued workflow commands independently resolve the instrument at the host. A
      // capability result cannot supply that authority to any other handler.
      const verifiedInstrumentPath = result?.decision === "outside-managed-scope" && result.authority === "operator-instrument" &&
        isIssuedCaller(ctx.subject.caller) && (runWrites.has(def.command) || def.command === "run-answer");
      const verifiedRunPath = result?.decision === "outside-managed-scope" && result.authority === "run-driver" &&
        !isIssuedCaller(ctx.subject.caller) && runDriverCommands.has(def.command);
      if (verifiedRunPath && def.command === "spawn" && hosted?.hasRunEnrollment(ctx.subject.caller) !== true)
        throw new EpEnvelopeError("permission-denied", "this Manager does not hold the run's helper enrollment", undefined, "not-executed");
      if (!verifiedInstrumentPath && !verifiedRunPath && (result?.decision !== "allowed" || (result.admin !== undefined && typeof result.admin !== "boolean"))) throw unavailable();
      const target = ctx.request.target;
      if (target) {
        const mapping = resolveTarget(target);
        if (mapping?.lifecycleUid !== target.lifecycleUid || (target.mappingRevision !== undefined && mapping.mappingRevision !== target.mappingRevision))
          throw new EpEnvelopeError("expired", "the target changed during current-grant authorization", undefined, "not-executed");
      }
      if (def.command === "spawn" && result.decision === "allowed" && result.admin !== undefined) spawnAdmin.set(ctx, result.admin);
      return def.handler(ctx);
    } };
  });
}
