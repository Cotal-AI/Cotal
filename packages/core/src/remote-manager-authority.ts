import { fromPublic } from "@nats-io/nkeys";
import { rawDigest, canonicalJson, isContractDigest } from "./canonical.js";
import { EpEnvelopeError } from "./endpoint-error.js";
import { isAccountNkey, isUserNkey } from "./identity.js";
import type { SessionTransferReceiver } from "./session-transfer.js";
import { assertDerivedOwnerToken, assertLifecycleToken, assertValidChannel, assertValidOwnerToken, principalKey } from "./subjects.js";

/** The manager-service authority operations. The request type and the host parser both read this
 *  list, so an operation added here is admitted by the parser too. */
export const REMOTE_MANAGER_AUTHORITY_OPERATIONS = Object.freeze(["prepare", "activate", "renew", "session", "retire", "keepPresence", "renewStandingBundle", "renewRunDriver", "transferReader"] as const);

/** The host-owned manager-service maintenance operations. The request type, the host parser, and
 *  the result check all read this list, so an operation added here is admitted by the parser too
 *  and cannot fall through another operation's branch. */
export const REMOTE_MANAGER_MAINTENANCE_OPERATIONS = Object.freeze(["evict-family-principal", "reconcile-registration"] as const);

/**
 * Closed request for one remote manager-service authority lifecycle.
 *
 * The caller chooses the opaque manager instance/lifecycle ids and generates the connection nkeys
 * locally. The host derives every actor from the instance id, fresh-checks `supervise`, binds every
 * issuance to this lifecycle, and returns host-signed JWTs only. No private seed, profile name,
 * permissions object, signer, or static trust material crosses this seam.
 */
export interface RemoteManagerAuthorityRequest {
  v: 1;
  kind: "manager-service-authority";
  operation: (typeof REMOTE_MANAGER_AUTHORITY_OPERATIONS)[number];
  space: string;
  /** The interactive ledger actor authenticating the request (normally `cli`). */
  actor: string;
  instanceId: string;
  managerLifecycleUid: string;
  requestId: string;
  /** Activate/renew proves the registration phase that preceded it. The opaque digest is minted
   * and validated by the host; it never carries permissions itself. */
  registrationProof?: string;
  /** Renewals only: account and current registration process fence, checked by the issuer. */
  accountPublicKey?: string;
  processEpoch?: number;
  /** Run renewal only: the active journal attempt and both caller-held connection nkeys. */
  run?: {
    runId: string;
    holder: string;
    takeoverId: string;
    epoch: number;
    fencingToken: number;
    driverId: string;
    mediatorId: string;
  };
  /** Session only: one fresh caller-generated serving nkey and the exact session coordinates. */
  session?: { id: string; endpoint: string; sessionId: string; epoch: number; exp: number };
  /** Retire only: one fresh requester nkey plus the exact terminal operation. The opId is stable
   * across retries but is never bearer authority; the target is what the returned grant confines. */
  retirement?: {
    id: string;
    target: { owner: string; actor: string; lifecycleUid: string };
    opId: string;
    serveEpoch: number;
  };
  /** Keep presence only: the current Manager serve epoch and a fresh nkey for one target alias. */
  serveEpoch?: number;
  keeper?: { id: string; target: { owner: string; actor: string; lifecycleUid: string } };
  /** Transfer reader only: one fresh caller-generated nkey for one `transcript-receive` or sweep over
   * this instance's own transfer bucket (docs/design/resume-transfer.md section 6). */
  transferReader?: { id: string };
  /** Activate only: the manager's canonical contract artifacts, already content-addressed by the
   * client. The host publishes exactly these after re-hashing and derives the registered surface;
   * arbitrary extra contracts are refused by closed artifact count/digest checks. */
  contractArtifacts?: unknown[];
  /** Activate only, in response to the host's v1 capability-authorization advertisement. */
  managerCapabilityAuthorizationVersion?: 1;
  identities: {
    supervisor: { id: string };
    executor: { id: string };
    serve: { id: string };
    goalWriter: { id: string };
    sessionLedger: { id: string };
  };
}

/** A bounded host-signed user JWT returned for a caller-generated nkey. The private seed stays
 * on the participant machine; the caller combines this JWT with that seed when connecting. */
export interface RemoteManagerCredential {
  jwt: string;
  exp: number;
}

/** Server-selected actors. They are fixed functions of the opaque instance id, never client input. */
export interface RemoteManagerActors {
  supervisor: string;
  executor: string;
  serve: string;
  goalWriter: string;
  sessionLedger: string;
}

/** Host-issued material for one phase of exactly one manager lifecycle. */
export interface RemoteManagerAuthorityMaterial {
  v: 1;
  kind: "manager-service-authority";
  operation: RemoteManagerAuthorityRequest["operation"];
  space: string;
  owner: string;
  actor: string;
  instanceId: string;
  lifecycleUid: string;
  requestId: string;
  registrationProof?: string;
  accountPublicKey?: string;
  processEpoch?: number;
  run?: RemoteManagerAuthorityRequest["run"];
  retirement?: RemoteManagerAuthorityRequest["retirement"];
  serveEpoch?: number;
  keeper?: RemoteManagerAuthorityRequest["keeper"];
  issuedAt: number;
  /** Earliest `exp` among the envelope's credentials, in milliseconds, as the issuer computes it.
   * The manager never compares it with a clock: each credential is a signed JWT whose `exp` the
   * broker verifies at connect, which is where expiry is enforced. Locally it is a coherence
   * bound: `materialCredential` refuses a credential whose own `exp` disagrees with it. */
  expiresAt: number;
  actors: RemoteManagerActors;
  identities: RemoteManagerAuthorityRequest["identities"];
  /** Prepare returns the deterministic proof that the host will require on activate/renew. */
  nextRegistrationProof?: string;
  /** An offer on prepare; a confirmation of the requested version on activate. */
  managerCapabilityAuthorizationVersion?: 1;
  /** `prepare` returns the supervisor; `activate` returns serve+goal/session; `renew` may
   * return every credential. An absent key is absent authority, never an implicit fallback. */
  credentials: Partial<{
    supervisor: RemoteManagerCredential;
    executor: RemoteManagerCredential;
    serve: RemoteManagerCredential;
    goalWriter: RemoteManagerCredential;
    sessionLedger: RemoteManagerCredential;
    runDriver: RemoteManagerCredential;
    runMediator: RemoteManagerCredential;
    sessionServing: RemoteManagerCredential;
    retirementRequester: RemoteManagerCredential;
    presenceKeeper: RemoteManagerCredential;
    transferReader: RemoteManagerCredential;
  }>;
}

/** Closed host-owned maintenance request for one remote manager registration. The participant
 * names an operation and, for eviction, the claimed family holders. The host re-binds every
 * coordinate to the authenticated owner and current registration before it acts. */
export interface RemoteManagerMaintenanceRequest {
  v: 1;
  kind: "manager-service-maintenance";
  operation: (typeof REMOTE_MANAGER_MAINTENANCE_OPERATIONS)[number];
  space: string;
  actor: string;
  instanceId: string;
  managerLifecycleUid: string;
  requestId: string;
  identities: RemoteManagerAuthorityRequest["identities"];
  /** Instance whose frozen gate or credential family the host operation touches. Eviction requires
   * this to equal `instanceId`; reconciliation may name a foreign slot holder in the same space. */
  targetInstanceId: string;
  /** Required only for `evict-family-principal`: 1 to `EVICT_PRINCIPALS_MAX` distinct
   *  holders, so one host request and one family scan cover a restart's sweep. Membership is
   *  host-enumerated, never trusted. */
  principals?: string[];
}

/** Exact maintenance request echo plus the host-owned result. */
export interface RemoteManagerMaintenanceResult {
  v: 1;
  kind: "manager-service-maintenance";
  operation: RemoteManagerMaintenanceRequest["operation"];
  space: string;
  owner: string;
  actor: string;
  instanceId: string;
  managerLifecycleUid: string;
  requestId: string;
  identities: RemoteManagerAuthorityRequest["identities"];
  targetInstanceId: string;
  principals?: string[];
  /** One result per requested principal, in request order. */
  evictions?: import("./evict.js").EvictionResult[];
  reconciliation?: import("./endpoint-reconcile.js").GateReconcileReport;
}

/**
 * Closed request for a remote manager to revalidate one retained managed agent on its host.
 *
 * The actor token and sentinel credential are existing per-agent material, not new authority. They
 * cross only the authenticated manager-authority HTTPS exchange and are consumed by the host's
 * current provider state. The host returns no credential or secret, only the current non-secret
 * ledger authority shape.
 */
export interface RemoteRetainedAgentValidationRequest {
  v: 1;
  kind: "manager-retained-agent-validation";
  space: string;
  /** The interactive actor whose fresh `supervise` grant authorizes this manager lifecycle. */
  actor: string;
  instanceId: string;
  managerLifecycleUid: string;
  requestId: string;
  registrationProof: string;
  serveEpoch: number;
  identities: RemoteManagerAuthorityRequest["identities"];
  target: { owner: string; actor: string; lifecycleUid: string };
  actorToken: string;
  sentinelCreds: string;
  includeRootExpiresAt?: boolean;
}

/** Closed refusal reasons returned by retained-agent validation when the host confirms the target
 *  lifecycle cannot be resumed. Absence or read faults never produce a typed refusal. */
export const REMOTE_RETAINED_AGENT_REFUSAL_REASONS = Object.freeze(["revoked", "retired", "superseded", "unknown-lifecycle"] as const);
export type RemoteRetainedAgentRefusalReason = (typeof REMOTE_RETAINED_AGENT_REFUSAL_REASONS)[number];

/** Exact non-secret answer to one retained-agent validation request. */
export interface RemoteRetainedAgentValidationResult {
  v: 1;
  kind: "manager-retained-agent-validation";
  space: string;
  owner: string;
  actor: string;
  instanceId: string;
  managerLifecycleUid: string;
  requestId: string;
  registrationProof: string;
  serveEpoch: number;
  target: RemoteRetainedAgentValidationRequest["target"];
  authority: import("./auth-provider.js").RetainedAgentAuthority;
}

/** Closed non-secret refusal for one retained-agent validation request. Answered only after
 *  owner-limited Manager authorization, carrying echoed coordinates and a confirmed reason. */
export interface RemoteRetainedAgentRefusalResult {
  v: 1;
  kind: "manager-retained-agent-refusal";
  space: string;
  owner: string;
  actor: string;
  instanceId: string;
  managerLifecycleUid: string;
  requestId: string;
  registrationProof: string;
  serveEpoch: number;
  target: RemoteRetainedAgentValidationRequest["target"];
  reason: RemoteRetainedAgentRefusalReason;
}

/** Closed answer union for one retained-agent validation request. */
export type RemoteRetainedAgentValidationAnswer =
  | RemoteRetainedAgentValidationResult
  | RemoteRetainedAgentRefusalResult;

/** Closed host-owned boot scan. The participant supplies no filter and receives parsed manager
 * goal-index rows for its authenticated owner only, never a records credential or raw KV body. */
export interface RemoteManagerGoalIndexScanRequest {
  v: 1;
  kind: "manager-goal-index-scan";
  space: string;
  actor: string;
  instanceId: string;
  managerLifecycleUid: string;
  requestId: string;
  registrationProof: string;
  serveEpoch: number;
  identities: RemoteManagerAuthorityRequest["identities"];
}

export interface RemoteManagerGoalIndexScanResult {
  v: 1;
  kind: "manager-goal-index-scan";
  space: string;
  owner: string;
  actor: string;
  instanceId: string;
  managerLifecycleUid: string;
  requestId: string;
  registrationProof: string;
  serveEpoch: number;
  entries: import("./endpoint-action.js").GoalIndexEntry[];
}

/** Closed, non-transferable serve-time admin decision for one exact endpoint caller. */
export interface RemoteManagerAdminAuthorizationRequest {
  v: 1;
  kind: "manager-admin-authorization";
  space: string;
  /** Interactive actor whose current `supervise` grant authorizes this manager lifecycle. */
  actor: string;
  instanceId: string;
  managerLifecycleUid: string;
  requestId: string;
  registrationProof: string;
  serveEpoch: number;
  identities: RemoteManagerAuthorityRequest["identities"];
  /** Registered manager relay of the broker-authenticated endpoint caller tuple. */
  caller: { owner: string; actor: string; lifecycleUid: string };
}

/** Exact echo plus one host-derived boolean. No scope or ledger row crosses the seam. */
export interface RemoteManagerAdminAuthorizationResult {
  v: 1;
  kind: "manager-admin-authorization";
  space: string;
  owner: string;
  actor: string;
  instanceId: string;
  managerLifecycleUid: string;
  requestId: string;
  registrationProof: string;
  serveEpoch: number;
  identities: RemoteManagerAuthorityRequest["identities"];
  caller: RemoteManagerAdminAuthorizationRequest["caller"];
  authorized: boolean;
}

/** Fresh approval for the issued subject of a skills command or an agent app change on a registered computer. The kind
 *  keeps the name of the commands it was made for. */
export interface RemoteManagerSkillsAuthorizationRequest extends Omit<RemoteManagerAdminAuthorizationRequest, "kind" | "caller"> {
  kind: "manager-skills-authorization";
  subject: string;
}

export interface RemoteManagerSkillsAuthorizationResult extends RemoteManagerSkillsAuthorizationRequest {
  owner: string;
  authorized: boolean;
}

/** Closed pre-run decision for one exact native personal caller lifecycle. */
export interface RemoteManagerParticipationAuthorizationRequest {
  v: 1;
  kind: "manager-participation-authorization";
  space: string;
  actor: string;
  instanceId: string;
  managerLifecycleUid: string;
  requestId: string;
  registrationProof: string;
  serveEpoch: number;
  identities: RemoteManagerAuthorityRequest["identities"];
  caller: { owner: string; actor: string; lifecycleUid: string };
}

/** Exact request echo plus the host-derived authorization decision. */
export interface RemoteManagerParticipationAuthorizationResult extends RemoteManagerParticipationAuthorizationRequest {
  owner: string;
  authorized: boolean;
}

/** Build the closed request a registered manager sends for one native workflow participant. */
export function remoteManagerParticipationAuthorizationRequest(
  manager: { space: string; instanceId: string; lifecycleUid: string; identities: RemoteManagerAuthorityRequest["identities"] },
  actor: string,
  registrationProof: string,
  serveEpoch: number,
  caller: RemoteManagerParticipationAuthorizationRequest["caller"],
  requestId: string,
): RemoteManagerParticipationAuthorizationRequest {
  return { v: 1, kind: "manager-participation-authorization", space: manager.space, actor,
    instanceId: manager.instanceId, managerLifecycleUid: manager.lifecycleUid, requestId,
    registrationProof, serveEpoch, identities: manager.identities, caller };
}

/** Bind an untrusted host decision to the exact request before using its boolean. */
export function remoteManagerParticipationAuthorized(
  raw: unknown,
  request: RemoteManagerParticipationAuthorizationRequest,
  expectedOwner: string,
): boolean {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw))
    throw new Error("manager participation authorization returned a non-object result");
  const result = raw as Record<string, unknown>;
  const fields = ["v", "kind", "space", "owner", "actor", "instanceId", "managerLifecycleUid", "requestId", "registrationProof", "serveEpoch", "identities", "caller", "authorized"];
  if (Object.keys(result).sort().join(",") !== fields.sort().join(",") || result.v !== 1 ||
      result.kind !== request.kind || result.space !== request.space || result.owner !== expectedOwner ||
      result.actor !== request.actor || result.instanceId !== request.instanceId ||
      result.managerLifecycleUid !== request.managerLifecycleUid || result.requestId !== request.requestId ||
      result.registrationProof !== request.registrationProof || result.serveEpoch !== request.serveEpoch ||
      canonicalJson(result.identities) !== canonicalJson(request.identities) ||
      canonicalJson(result.caller) !== canonicalJson(request.caller) ||
      typeof result.authorized !== "boolean")
    throw new Error("manager participation authorization returned different manager, caller, owner, or boolean coordinates");
  return result.authorized;
}

/**
 * Closed wire request for host-owned managed agent enrollment (#1972).
 *
 * The participant generates the standing `actorToken` locally, persists it at 0600 BEFORE the
 * request, and sends ONLY its SHA-256 digest. The plaintext secret never leaves the participant
 * machine. The host alone picks the lifecycle UID, so the request carries none: a participant that
 * could name the UID could aim a fresh grant at a retired or retiring incarnation.
 */
export interface RemoteManagedAgentEnrollmentRequest {
  v: 1;
  kind: "manager-managed-agent-enrollment";
  space: string;
  /** The interactive actor whose fresh `supervise` grant authorizes this manager lifecycle. */
  actor: string;
  instanceId: string;
  managerLifecycleUid: string;
  requestId: string;
  registrationProof: string;
  serveEpoch: number;
  target: {
    actor: string;
    /** SHA-256 hash of the locally generated actorToken. Plaintext never leaves the participant. */
    tokenHash: string;
    role?: string;
    label?: string;
    capabilities?: string[];
    subscribe?: string[];
    allowSubscribe?: string[];
    allowPublish?: string[];
    eventPayloads?: false;
  };
  /** The spawn request this enrollment answers, when a caller asked for it: the request subject the
   *  manager served, and the run whose driver sent it. The host bounds the helper by the caller it
   *  observed publishing that subject, never by this field's word. Absent for a spawn the manager
   *  starts on its own behalf, whose parent is the manager. */
  spawn?: { served: string; runId?: string };
  identities: RemoteManagerAuthorityRequest["identities"];
}

/** Host-issued authority material returned to the remote manager upon enrollment. */
export interface RemoteManagedAgentEnrollmentResult {
  v: 1;
  kind: "manager-managed-agent-enrollment";
  space: string;
  owner: string;
  actor: string;
  instanceId: string;
  managerLifecycleUid: string;
  requestId: string;
  registrationProof: string;
  serveEpoch: number;
  material: {
    owner: string;
    actor: string;
    lifecycleUid: string;
    /** Space-wide callout sentinel credentials, NOT per-agent material. */
    sentinelCreds: string;
    subscribe: string[];
    allowSubscribe: string[];
    allowPublish: string[];
    /** Pinned public auth-service base URL for agent bearer exchange. */
    agentBearerExchangeUrl: string;
    channelProfile?: "service-checked";
    /** Epoch milliseconds. A lower bound on the incarnation root expiry. An older host omits it. */
    rootExpiresAt?: number;
    /** With the source's name of a session transfer only: the receiver the host recorded (SPEC 13.22). */
    receiver?: SessionTransferReceiver;
  };
  /** Display-only note that the host reserved a hosted runtime intent for this agent. Older hosts
   *  omit it. It authorizes nothing: a runtime create or status is decided by its own door. */
  runtimeIntent?: { state: "reserved" };
}

/** A present root expiry is a positive safe integer epoch in milliseconds. An omitted field stays omitted. */
export function parseOptionalRootExpiresAt(value: unknown, what: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0)
    throw new Error(`${what} rootExpiresAt must be a positive safe integer epoch in milliseconds`);
  return value;
}

/** Check the optional root expiry on a retained-validation authority. The rest of the authority is closed by its caller. */
export function parseRemoteRetainedAgentValidationResult(result: { authority?: unknown }): { rootExpiresAt?: number } {
  const authority = result?.authority;
  if (authority === null || typeof authority !== "object" || Array.isArray(authority))
    throw new Error("retained agent authority must be an object");
  return { rootExpiresAt: parseOptionalRootExpiresAt((authority as { rootExpiresAt?: unknown }).rootExpiresAt, "retained agent authority") };
}

/** Check the optional root lower bound on enrollment material. The rest of the material is closed by its caller. */
export function parseRemoteManagedAgentEnrollmentResult(result: { material?: unknown }): { rootExpiresAt?: number } {
  const material = result?.material;
  if (material === null || typeof material !== "object" || Array.isArray(material))
    throw new Error("managed agent enrollment material must be an object");
  return { rootExpiresAt: parseOptionalRootExpiresAt((material as { rootExpiresAt?: unknown }).rootExpiresAt, "managed agent enrollment material") };
}

/**
 * Closed wire request for host preparation of terminal managed agent retirement (#1972 P0/P1).
 *
 * The opId is derived from the target lifecycle UID, never selected: the participant's retries,
 * the host's release, and the terminal auth barrier all converge on one operation.
 */
export interface RemoteManagedAgentPrepareRetirementRequest {
  v: 1;
  kind: "manager-managed-agent-prepare-retirement";
  space: string;
  actor: string;
  instanceId: string;
  managerLifecycleUid: string;
  requestId: string;
  registrationProof: string;
  serveEpoch: number;
  target: { owner: string; actor: string; lifecycleUid: string };
  opId: string;
  identities: RemoteManagerAuthorityRequest["identities"];
}

/** Release confirmation returned once the host committed phase P1. */
export interface RemoteManagedAgentPrepareRetirementResult {
  v: 1;
  kind: "manager-managed-agent-prepare-retirement";
  space: string;
  owner: string;
  actor: string;
  instanceId: string;
  managerLifecycleUid: string;
  requestId: string;
  target: RemoteManagedAgentPrepareRetirementRequest["target"];
  opId: string;
  prepared: true;
}

/** The host's record of one hosted runtime intent. Forward-only and host-internal: the participant
 *  reads it and never selects a transition. */
export const MANAGED_AGENT_RUNTIME_STATES = Object.freeze(["reserved", "creating", "bound", "create-unknown", "closing", "closed"] as const);
export type ManagedAgentRuntimeState = (typeof MANAGED_AGENT_RUNTIME_STATES)[number];
/** Readiness is an observation, not a state. `bound` means a known handle, not a ready agent. */
export const MANAGED_AGENT_RUNTIME_READINESS = Object.freeze(["ready", "bound-not-ready", "none"] as const);
export type ManagedAgentRuntimeReadiness = (typeof MANAGED_AGENT_RUNTIME_READINESS)[number];
/** The host's terminal retirement phase for the target, when one has started. */
export const MANAGED_AGENT_RETIREMENT_PHASES = Object.freeze(["intent", "released", "retired", "deprovisioned", "terminal"] as const);
export type ManagedAgentRetirementPhase = (typeof MANAGED_AGENT_RETIREMENT_PHASES)[number];

/**
 * Closed wire request asking the host to create the hosted runtime for one already-enrolled managed
 * agent. The target is the host-selected coordinate the enrollment returned. The request carries no
 * provider reference, handle, or name: the host alone issues and holds those, so a request that
 * names one is refused rather than ignored.
 */
export interface RemoteManagedAgentRuntimeCreateRequest {
  v: 1;
  kind: "manager-managed-agent-runtime-create";
  space: string;
  actor: string;
  instanceId: string;
  managerLifecycleUid: string;
  requestId: string;
  registrationProof: string;
  serveEpoch: number;
  target: { owner: string; actor: string; lifecycleUid: string };
  identities: RemoteManagerAuthorityRequest["identities"];
}

/** Closed wire request reading the host's runtime intent for one managed agent. Authorizes no effect. */
export interface RemoteManagedAgentRuntimeStatusRequest extends Omit<RemoteManagedAgentRuntimeCreateRequest, "kind"> {
  kind: "manager-managed-agent-runtime-status";
}

export type RemoteManagedAgentRuntimeRequest = RemoteManagedAgentRuntimeCreateRequest | RemoteManagedAgentRuntimeStatusRequest;

/** SPEC §13.19's declaration-only serving request. Parsing grants no authority; the auth
 *  and host owners must implement current registration, child, snapshot and clock checks. */
export interface RemoteManagedAgentToolResultServingRequest extends RemoteManagerEnvelope {
  v: 1;
  kind: "manager-managed-agent-tool-result-serving";
  accountPublicKey: string;
  serveEpoch: number;
  operation: "issue" | "renew";
  target: { owner: string; actor: string; lifecycleUid: string };
}

/** The host's answer to a runtime create or status request: the request echo plus the host state. */
export interface RemoteManagedAgentRuntimeResult {
  v: 1;
  kind: RemoteManagedAgentRuntimeRequest["kind"];
  space: string;
  owner: string;
  actor: string;
  instanceId: string;
  managerLifecycleUid: string;
  requestId: string;
  target: RemoteManagedAgentRuntimeCreateRequest["target"];
  state: ManagedAgentRuntimeState;
  readiness: ManagedAgentRuntimeReadiness;
  retirementPhase?: ManagedAgentRetirementPhase;
}

export function remoteManagerActors(instanceId: string): RemoteManagerActors {
  return {
    supervisor: `manager_${instanceId}`,
    executor: `manager_exec_${instanceId}`,
    serve: `manager_serve_${instanceId}`,
    goalWriter: `manager_goal_${instanceId}`,
    sessionLedger: `manager_session_${instanceId}`,
  };
}

/** Serialize a remote manager's serve principal through the shared owner/actor token validator. */
export function remoteManagerServePrincipal(owner: string, instanceId: string): string {
  return principalKey(owner, remoteManagerActors(instanceId).serve).key;
}

/** Derive a keeper actor separate from serve and every other target alias of this Manager. */
export function remoteManagerKeeperActor(instanceId: string, targetActor: string): string {
  return `manager_keep_${rawDigest(`${assertLifecycleToken(instanceId)}:${assertValidOwnerToken(targetActor)}`).slice("sha256:".length, "sha256:".length + 32)}`;
}

/** The Manager credential family holder to verify-evict for this target's keeper. */
export function remoteManagerKeeperPrincipal(owner: string, instanceId: string, targetActor: string): string {
  return principalKey(owner, remoteManagerKeeperActor(instanceId, targetActor)).key;
}

/** Deterministic proof binding one remote Manager lifecycle to its owner, identities, and artifacts.
 * Only activation binds contract artifacts. */
export function remoteManagerRegistrationProof(
  owner: string,
  registration: { space: string; instanceId: string; lifecycleUid: string; identities: RemoteManagerAuthorityRequest["identities"] },
  contractArtifacts: unknown[] = [],
): string {
  return rawDigest(JSON.stringify({
    v: 1,
    space: registration.space,
    owner,
    instanceId: registration.instanceId,
    lifecycleUid: registration.lifecycleUid,
    actors: remoteManagerActors(registration.instanceId),
    // The manager passes its identity state, which also holds the private seeds; the host has only
    // the ids its request carries.
    identities: Object.fromEntries(REMOTE_MANAGER_IDENTITY_NAMES.map((name) => [name, { id: registration.identities[name].id }])),
    artifactDigests: contractArtifacts.map((value) => rawDigest(JSON.stringify(value))),
  }));
}

/** The one terminal operation identity for a managed lifecycle. It is derived, never selected:
 * manager retries, hosted authority issuance, and the auth barrier therefore converge on one op.
 * The id is 26 hex chars, so it is itself a lifecycle token (`[a-z0-9]{26,32}`). */
export function managedRetirementOpId(lifecycleUid: string): string {
  return rawDigest(`retire:${assertLifecycleToken(lifecycleUid)}`).slice("sha256:".length, "sha256:".length + 26);
}

/** The five standing identities of a remote manager. A parsed `identities` object keeps this key
 *  order, which the registration proofs digest. */
export const REMOTE_MANAGER_IDENTITY_NAMES = Object.freeze(["supervisor", "executor", "serve", "goalWriter", "sessionLedger"] as const);

/** Closed parser for a request's `identities` field: exactly the five names, each exactly `{ id }`
 *  with a user nkey. `fail` throws the calling parser's error, so each request keeps its own prefix. */
export function parseRemoteManagerIdentities(raw: unknown, fail: (detail: string) => never): RemoteManagerAuthorityRequest["identities"] {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) fail("requires identities");
  const ids = raw as Record<string, unknown>;
  if (Object.keys(ids).sort().join(",") !== [...REMOTE_MANAGER_IDENTITY_NAMES].sort().join(","))
    fail(`identities must contain exactly ${REMOTE_MANAGER_IDENTITY_NAMES.join(", ")}`);
  const identities = {} as RemoteManagerAuthorityRequest["identities"];
  for (const name of REMOTE_MANAGER_IDENTITY_NAMES) {
    const item = ids[name];
    if (item === null || typeof item !== "object" || Array.isArray(item) || Object.keys(item as object).join(",") !== "id")
      fail(`identities.${name} must be exactly { id }`);
    const id = (item as { id?: unknown }).id;
    if (!isUserNkey(id)) fail(`identities.${name}.id must be a user nkey`);
    identities[name] = { id };
  }
  return identities;
}

/** The bound on one enrollment ACL list. A grant wider than this is a configuration mistake, and a
 *  request carrying thousands of patterns is a body-size attack on the host's derivation. */
const MAX_ENROLLMENT_LIST = 64;

function enrollmentError(what: string, detail: string): never {
  throw new EpEnvelopeError("bad-request", `${what} request ${detail}`);
}

/** The envelope fields every request from a registered manager carries. */
export interface RemoteManagerEnvelope {
  space: string;
  actor: string;
  instanceId: string;
  managerLifecycleUid: string;
  requestId: string;
  registrationProof: string;
  identities: RemoteManagerAuthorityRequest["identities"];
}

/** The base fields shared by manager requests and user intents. A manager's lifecycle checks stay
 *  between the same base checks as before, preserving the first refusal for multi-fault requests. */
function parseBaseRequestEnvelope(
  o: Record<string, unknown>, kind: string, what: string, managerLifecycle = false,
): Pick<RemoteManagerEnvelope, "space" | "actor" | "instanceId" | "requestId"> {
  if (o.v !== 1 || o.kind !== kind) enrollmentError(what, `must carry { v: 1, kind: ${JSON.stringify(kind)} }`);
  const fields = managerLifecycle
    ? ["space", "actor", "instanceId", "managerLifecycleUid", "requestId"]
    : ["space", "actor", "instanceId", "requestId"];
  for (const key of fields)
    if (typeof o[key] !== "string" || (o[key] as string).length === 0) enrollmentError(what, `requires non-empty ${key}`);
  assertValidOwnerToken(o.actor as string);
  assertLifecycleToken(o.instanceId as string, `${what} instanceId`);
  if (managerLifecycle) assertLifecycleToken(o.managerLifecycleUid as string, `${what} lifecycleUid`);
  if (!/^[A-Za-z0-9_-]{22,64}$/.test(o.requestId as string))
    enrollmentError(what, "requestId must be a 22-64 character idempotency token");
  return { space: o.space as string, actor: o.actor as string, instanceId: o.instanceId as string, requestId: o.requestId as string };
}

/** Closed parser for the envelope of a request from a registered manager. `what` names the request
 *  in every refusal, so each request keeps its own prefix. The epoch differs per request
 *  (`serveEpoch` or `processEpoch`), so each caller checks its own. `registrationProof` is false for
 *  a request that must carry none, such as manager-service `prepare`. */
export function parseRemoteManagerEnvelope(o: Record<string, unknown>, kind: string, what: string): RemoteManagerEnvelope;
export function parseRemoteManagerEnvelope(
  o: Record<string, unknown>, kind: string, what: string, registrationProof: boolean,
): Omit<RemoteManagerEnvelope, "registrationProof"> & { registrationProof?: string };
export function parseRemoteManagerEnvelope(o: Record<string, unknown>, kind: string, what: string, registrationProof = true) {
  const { space, actor, instanceId, requestId } = parseBaseRequestEnvelope(o, kind, what, true);
  if (registrationProof) {
    if (!isContractDigest(o.registrationProof))
      enrollmentError(what, "requires a sha256 registrationProof");
  } else if (o.registrationProof !== undefined) enrollmentError(what, "must not carry registrationProof");
  const identities = parseRemoteManagerIdentities(o.identities, (detail) => enrollmentError(what, detail));
  return {
    space,
    actor,
    instanceId,
    managerLifecycleUid: o.managerLifecycleUid as string,
    requestId,
    ...(registrationProof ? { registrationProof: o.registrationProof as string } : {}),
    identities,
  };
}

function parseManagedAgentEnvelope(o: Record<string, unknown>, what: string, kind: string): RemoteManagerEnvelope & { serveEpoch: number } {
  const envelope = parseRemoteManagerEnvelope(o, kind, what);
  if (typeof o.serveEpoch !== "number" || !Number.isSafeInteger(o.serveEpoch) || o.serveEpoch < 0)
    enrollmentError(what, "serveEpoch must be a non-negative safe integer");
  return { ...envelope, serveEpoch: o.serveEpoch };
}

/** One optional channel/pattern list on an enrollment target: bounded, string-only, in-grammar. */
function parseEnrollmentList(value: unknown, what: string, field: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) enrollmentError(what, `target.${field} must be an array of channel patterns when present`);
  if (value.length > MAX_ENROLLMENT_LIST)
    enrollmentError(what, `target.${field} carries ${value.length} entries, more than the ${MAX_ENROLLMENT_LIST}-entry bound`);
  for (const item of value) {
    if (typeof item !== "string" || item.length === 0) enrollmentError(what, `target.${field} must contain only non-empty strings`);
    assertValidChannel(item);
  }
  return [...(value as string[])];
}

/**
 * Parse the enrollment request without retaining unknown input fields. The host derives the
 * lifecycle UID, the role, and the effective ACLs itself, so this parser proves only that what
 * arrived is in-grammar and bounded; it never widens a grant.
 */
export function parseRemoteManagedAgentEnrollmentRequest(raw: unknown): RemoteManagedAgentEnrollmentRequest {
  const what = "managed agent enrollment";
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) enrollmentError(what, "must be an object");
  const o = raw as Record<string, unknown>;
  const allowed = new Set([
    "v", "kind", "space", "actor", "instanceId", "managerLifecycleUid", "requestId",
    "registrationProof", "serveEpoch", "target", "spawn", "identities",
  ]);
  for (const key of Object.keys(o))
    if (!allowed.has(key)) enrollmentError(what, `carries unknown field ${JSON.stringify(key)} (the protocol is closed)`);
  const envelope = parseManagedAgentEnvelope(o, what, "manager-managed-agent-enrollment");
  const target = parseLaunchTarget(o.target, what, true);
  const spawn = o.spawn === undefined ? undefined : parseEnrollmentSpawn(o.spawn, what);
  return {
    v: 1,
    kind: "manager-managed-agent-enrollment",
    ...envelope,
    target: { ...target, tokenHash: parseTokenHash((o.target as Record<string, unknown>).tokenHash, what) },
    ...(spawn !== undefined ? { spawn } : {}),
  };
}

/** The served spawn an enrollment answers: a request subject and, for a run's spawn, its run id.
 *  Only the shape is checked here; the host checks the subject against what it observed. */
function parseEnrollmentSpawn(value: unknown, what: string): { served: string; runId?: string } {
  if (value === null || typeof value !== "object" || Array.isArray(value)) enrollmentError(what, "spawn must be an object when present");
  const v = value as Record<string, unknown>;
  for (const key of Object.keys(v))
    if (key !== "served" && key !== "runId") enrollmentError(what, `spawn carries unknown field ${JSON.stringify(key)} (the protocol is closed)`);
  if (typeof v.served !== "string" || v.served.length === 0 || v.served.length > 512 || !v.served.startsWith("cotal."))
    enrollmentError(what, "spawn.served must be the served request subject");
  if (v.runId !== undefined && (typeof v.runId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(v.runId)))
    enrollmentError(what, "spawn.runId must be a run id token when present");
  return { served: v.served as string, ...(v.runId !== undefined ? { runId: v.runId as string } : {}) };
}

/** The digest, never the secret: a request that carried the plaintext standing token would put an
 *  agent's whole exchange authority on the wire and in the host's logs. */
function parseTokenHash(value: unknown, what: string): string {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value))
    enrollmentError(what, "target.tokenHash must be a lowercase hex sha256 digest of the locally held actorToken");
  return value;
}

/** The enrollment target without its token digest. `withTokenHash` admits the digest key, which the caller parses. */
function parseLaunchTarget(target: unknown, what: string, withTokenHash: boolean): DelegatedUserLaunchTarget {
  if (target === null || typeof target !== "object" || Array.isArray(target)) enrollmentError(what, "requires a target");
  const t = target as Record<string, unknown>;
  const targetAllowed = new Set(["actor", "role", "label", "capabilities", "subscribe", "allowSubscribe", "allowPublish", "eventPayloads", ...(withTokenHash ? ["tokenHash"] : [])]);
  for (const key of Object.keys(t))
    if (!targetAllowed.has(key)) enrollmentError(what, `target carries unknown field ${JSON.stringify(key)} (the protocol is closed)`);
  if (typeof t.actor !== "string" || t.actor.length === 0) enrollmentError(what, "target requires a non-empty actor");
  assertValidOwnerToken(t.actor);
  if (t.role !== undefined && (typeof t.role !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(t.role)))
    enrollmentError(what, "target.role must be a 1-64 character role token when present");
  if (t.label !== undefined && (typeof t.label !== "string" || t.label.length === 0 || t.label.length > 256))
    enrollmentError(what, "target.label must be a 1-256 character string when present");
  if (t.capabilities !== undefined) {
    if (!Array.isArray(t.capabilities)) enrollmentError(what, "target.capabilities must be an array when present");
    if (t.capabilities.length > MAX_ENROLLMENT_LIST)
      enrollmentError(what, `target.capabilities carries ${t.capabilities.length} entries, more than the ${MAX_ENROLLMENT_LIST}-entry bound`);
    for (const cap of t.capabilities)
      if (typeof cap !== "string" || !/^[A-Za-z0-9_:-]{1,64}$/.test(cap))
        enrollmentError(what, "target.capabilities must contain only 1-64 character capability tokens");
  }
  if (t.eventPayloads !== undefined && t.eventPayloads !== false)
    enrollmentError(what, "target.eventPayloads must be false when present");
  const subscribe = parseEnrollmentList(t.subscribe, what, "subscribe");
  const allowSubscribe = parseEnrollmentList(t.allowSubscribe, what, "allowSubscribe");
  const allowPublish = parseEnrollmentList(t.allowPublish, what, "allowPublish");
  return {
    actor: t.actor,
    ...(t.role !== undefined ? { role: t.role as string } : {}),
    ...(t.label !== undefined ? { label: t.label as string } : {}),
    ...(t.capabilities !== undefined ? { capabilities: [...(t.capabilities as string[])] } : {}),
    ...(subscribe !== undefined ? { subscribe } : {}),
    ...(allowSubscribe !== undefined ? { allowSubscribe } : {}),
    ...(allowPublish !== undefined ? { allowPublish } : {}),
    ...(t.eventPayloads === false ? { eventPayloads: false as const } : {}),
  };
}

/**
 * Parse the prepare-retirement request without retaining unknown input fields. The opId is checked
 * against {@link managedRetirementOpId} here, so a caller cannot name a second operation for one
 * lifecycle and split the terminal barrier in two.
 */
export function parseRemoteManagedAgentPrepareRetirementRequest(raw: unknown): RemoteManagedAgentPrepareRetirementRequest {
  const what = "managed agent prepare-retirement";
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) enrollmentError(what, "must be an object");
  const o = raw as Record<string, unknown>;
  const allowed = new Set([
    "v", "kind", "space", "actor", "instanceId", "managerLifecycleUid", "requestId",
    "registrationProof", "serveEpoch", "target", "opId", "identities",
  ]);
  for (const key of Object.keys(o))
    if (!allowed.has(key)) enrollmentError(what, `carries unknown field ${JSON.stringify(key)} (the protocol is closed)`);
  const envelope = parseManagedAgentEnvelope(o, what, "manager-managed-agent-prepare-retirement");
  const parsedTarget = parseRetirementTarget(o.target, what);
  if (typeof o.opId !== "string" || o.opId.length === 0) enrollmentError(what, "requires a non-empty opId");
  assertLifecycleToken(o.opId, `${what} opId`);
  if (o.opId !== managedRetirementOpId(parsedTarget.lifecycleUid))
    enrollmentError(what, `opId must be the derived terminal operation id for lifecycle ${parsedTarget.lifecycleUid}`);
  return {
    v: 1,
    kind: "manager-managed-agent-prepare-retirement",
    ...envelope,
    target: parsedTarget,
    opId: o.opId,
  };
}

function parseRetirementTarget(target: unknown, what: string): RemoteManagedAgentPrepareRetirementRequest["target"] {
  if (target === null || typeof target !== "object" || Array.isArray(target) ||
      Object.keys(target as object).sort().join(",") !== "actor,lifecycleUid,owner")
    enrollmentError(what, "target must be exactly { owner, actor, lifecycleUid }");
  const t = target as Record<string, unknown>;
  if (typeof t.owner !== "string" || typeof t.actor !== "string" || typeof t.lifecycleUid !== "string")
    enrollmentError(what, "target must contain string owner, actor, and lifecycleUid");
  return {
    owner: assertDerivedOwnerToken(t.owner),
    actor: assertValidOwnerToken(t.actor),
    lifecycleUid: assertLifecycleToken(t.lifecycleUid, `${what} target lifecycleUid`),
  };
}

/** The closed top-level fields of a runtime create or status request. */
const RUNTIME_REQUEST_KEYS: ReadonlySet<string> = new Set([
  "v", "kind", "space", "actor", "instanceId", "managerLifecycleUid", "requestId",
  "registrationProof", "serveEpoch", "identities", "target",
]);

/** One closed runtime request parser for both kinds. The target is exactly the host-selected
 *  coordinate an enrollment returned, so a provider reference, handle, or name has nowhere to go. */
function parseRemoteManagedAgentRuntimeRequest<K extends RemoteManagedAgentRuntimeRequest["kind"]>(
  raw: unknown,
  kind: K,
  what: string,
): Extract<RemoteManagedAgentRuntimeRequest, { kind: K }> {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) enrollmentError(what, "must be an object");
  const o = raw as Record<string, unknown>;
  for (const key of Object.keys(o))
    if (!RUNTIME_REQUEST_KEYS.has(key)) enrollmentError(what, `carries unknown field ${JSON.stringify(key)} (the protocol is closed)`);
  const envelope = parseManagedAgentEnvelope(o, what, kind);
  const target = o.target;
  if (target === null || typeof target !== "object" || Array.isArray(target)) enrollmentError(what, "requires a target");
  const targetAllowed = new Set(["owner", "actor", "lifecycleUid"]);
  for (const key of Object.keys(target as object))
    if (!targetAllowed.has(key)) enrollmentError(what, `target carries unknown field ${JSON.stringify(key)} (the protocol is closed)`);
  const t = target as Record<string, unknown>;
  if (typeof t.owner !== "string" || typeof t.actor !== "string" || typeof t.lifecycleUid !== "string")
    enrollmentError(what, "target must be exactly { owner, actor, lifecycleUid } as strings");
  return {
    v: 1,
    kind,
    ...envelope,
    target: {
      owner: assertDerivedOwnerToken(t.owner),
      actor: assertValidOwnerToken(t.actor),
      lifecycleUid: assertLifecycleToken(t.lifecycleUid, `${what} target lifecycleUid`),
    },
  } as Extract<RemoteManagedAgentRuntimeRequest, { kind: K }>;
}

/** Parse the closed issue/renew request through the shared managed-agent envelope.
 *  There is no dispatch, signer, resume operation or caller-selected profile in this slice. */
export function parseRemoteManagedAgentToolResultServingRequest(raw: unknown): RemoteManagedAgentToolResultServingRequest {
  const what = "managed agent tool-result serving";
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) enrollmentError(what, "must be an object");
  let o: Record<string, unknown>;
  try { o = JSON.parse(canonicalJson(raw)) as Record<string, unknown>; }
  catch { enrollmentError(what, "must be interchangeable JSON"); }
  const keys = new Set([...RUNTIME_REQUEST_KEYS, "operation", "accountPublicKey"]);
  for (const key of Object.keys(o))
    if (!keys.has(key)) enrollmentError(what, "carries an unknown field (the protocol is closed)");
  if (o.operation !== "issue" && o.operation !== "renew") enrollmentError(what, "operation must be issue or renew");
  try {
    const envelope = parseManagedAgentEnvelope(o, what, "manager-managed-agent-tool-result-serving");
    if (!/^[A-Za-z0-9_-]+$/.test(envelope.space)) enrollmentError(what, "space must be a literal routing token");
    const target = Object.freeze(parseRetirementTarget(o.target, what));
    const accountPublicKey = parseAccountPublicKey(o.accountPublicKey, what);
    fromPublic(accountPublicKey);
    for (const identity of Object.values(envelope.identities)) Object.freeze(identity);
    Object.freeze(envelope.identities);
    return Object.freeze({ v: 1, kind: "manager-managed-agent-tool-result-serving", ...envelope,
      accountPublicKey, operation: o.operation, target });
  } catch (error) {
    if (error instanceof EpEnvelopeError) throw error;
    enrollmentError(what, "has invalid identity coordinates");
  }
}

/** Parse a runtime-create request without retaining unknown input fields. */
export function parseRemoteManagedAgentRuntimeCreateRequest(raw: unknown): RemoteManagedAgentRuntimeCreateRequest {
  return parseRemoteManagedAgentRuntimeRequest(raw, "manager-managed-agent-runtime-create", "managed agent runtime-create");
}

/** Parse a runtime-status request without retaining unknown input fields. */
export function parseRemoteManagedAgentRuntimeStatusRequest(raw: unknown): RemoteManagedAgentRuntimeStatusRequest {
  return parseRemoteManagedAgentRuntimeRequest(raw, "manager-managed-agent-runtime-status", "managed agent runtime-status");
}

/** The host's answer for one runtime request: three closed enums, nothing else. */
function assertRuntimeAnswer(
  answer: { state: unknown; readiness: unknown; retirementPhase?: unknown },
  what: string,
): void {
  if (!(MANAGED_AGENT_RUNTIME_STATES as readonly unknown[]).includes(answer.state))
    throw new Error(`${what} state must be one of ${MANAGED_AGENT_RUNTIME_STATES.join("|")}`);
  if (!(MANAGED_AGENT_RUNTIME_READINESS as readonly unknown[]).includes(answer.readiness))
    throw new Error(`${what} readiness must be one of ${MANAGED_AGENT_RUNTIME_READINESS.join("|")}`);
  if (answer.retirementPhase !== undefined && !(MANAGED_AGENT_RETIREMENT_PHASES as readonly unknown[]).includes(answer.retirementPhase))
    throw new Error(`${what} retirementPhase must be one of ${MANAGED_AGENT_RETIREMENT_PHASES.join("|")} when present`);
}

/** Build the host's closed answer to one parsed runtime request under the door-verified owner. */
export function remoteManagedAgentRuntimeResult(
  request: RemoteManagedAgentRuntimeRequest,
  owner: string,
  answer: { state: ManagedAgentRuntimeState; readiness: ManagedAgentRuntimeReadiness; retirementPhase?: ManagedAgentRetirementPhase },
): RemoteManagedAgentRuntimeResult {
  assertRuntimeAnswer(answer, "managed agent runtime result");
  return {
    v: 1,
    kind: request.kind,
    space: request.space,
    owner,
    actor: request.actor,
    instanceId: request.instanceId,
    managerLifecycleUid: request.managerLifecycleUid,
    requestId: request.requestId,
    target: { ...request.target },
    state: answer.state,
    readiness: answer.readiness,
    ...(answer.retirementPhase !== undefined ? { retirementPhase: answer.retirementPhase } : {}),
  };
}

/** Bind an untrusted runtime result to the request that produced it. The result is closed, echoes
 *  every request coordinate, and names the target's own owner. */
export function parseRemoteManagedAgentRuntimeResult(raw: unknown, request: RemoteManagedAgentRuntimeRequest): RemoteManagedAgentRuntimeResult {
  const what = `managed agent ${request.kind === "manager-managed-agent-runtime-create" ? "runtime-create" : "runtime-status"} result`;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${what} must be an object`);
  const r = raw as Record<string, unknown>;
  const allowed = new Set([
    "v", "kind", "space", "owner", "actor", "instanceId", "managerLifecycleUid", "requestId",
    "target", "state", "readiness", "retirementPhase",
  ]);
  for (const key of Object.keys(r))
    if (!allowed.has(key)) throw new Error(`${what} carries unknown field ${JSON.stringify(key)} (the protocol is closed)`);
  // The target is compared by value over its closed key set; property order is not part of the schema.
  const t = r.target as Record<string, unknown> | null | undefined;
  const sameTarget = t !== null && typeof t === "object" && !Array.isArray(t) &&
    Object.keys(t).sort().join(",") === "actor,lifecycleUid,owner" &&
    t.owner === request.target.owner && t.actor === request.target.actor && t.lifecycleUid === request.target.lifecycleUid;
  if (r.v !== 1 || r.kind !== request.kind || r.space !== request.space || r.actor !== request.actor ||
      r.instanceId !== request.instanceId || r.managerLifecycleUid !== request.managerLifecycleUid ||
      r.requestId !== request.requestId || r.owner !== request.target.owner || !sameTarget)
    throw new Error(`${what} returned different lifecycle, request, owner, or target coordinates`);
  assertRuntimeAnswer(r as { state: unknown; readiness: unknown; retirementPhase?: unknown }, what);
  return remoteManagedAgentRuntimeResult(request, r.owner as string, r as unknown as RemoteManagedAgentRuntimeResult);
}

/**
 * Closed first-run admission for one hosted `run-start`, asked by a registered signerless manager.
 *
 * This is delegation to the registered trusted host, not a cryptographic proof of an arbitrary
 * forwarded message. The manager forwards the authenticated `ep.v1` request subject it served; the
 * host authenticates the manager's registration (account, owner, instance, lifecycle, process
 * epoch, current-registration proof), re-parses the subject itself, independently resolves the
 * issued generation it names with live sources, checks that ceiling permits that exact run-start
 * subject, and creates the immutable admission from the evidence. No ceiling, profile or caller
 * triple is accepted from the body.
 */
export interface RemoteRunAdmissionRequest {
  v: 1;
  kind: "manager-run-admission";
  space: string;
  actor: string;
  instanceId: string;
  managerLifecycleUid: string;
  requestId: string;
  registrationProof: string;
  accountPublicKey: string;
  processEpoch: number;
  identities: RemoteManagerAuthorityRequest["identities"];
  /** The host-minted run id and the served request subject, verbatim. */
  run: { runId: string; subject: string };
}

/** The admission the host created (or found written by an exact retry), with its store revision. */
export interface RemoteRunAdmissionResult {
  v: 1;
  kind: "manager-run-admission";
  requestId: string;
  runId: string;
  revision: number;
  admission: import("./run-admission.js").RunAdmission;
}

/** Issuer-observed keyed start or caller-confined exact read. No caller/run identity in body. */
export interface RemoteRunSubmissionRequest extends Omit<RemoteRunAdmissionRequest, "kind" | "run"> {
  kind: "manager-run-submission";
  subject: string;
}
export interface RemoteRunSubmissionResult {
  v: 1;
  kind: "manager-run-submission";
  requestId: string;
  winner: boolean;
  view: import("./run-submission.js").RunSubmissionView;
  admission?: import("./run-admission.js").RunAdmission;
}

/** Inspect or commit one exact issuer-observed served cancellation. Inspection is not a grant. */
export interface RemoteRunCancelRequest extends Omit<RemoteRunAdmissionRequest, "kind" | "run"> {
  kind: "manager-run-cancel";
  stage: "inspect" | "commit";
  subject: string;
  cancel: import("./run-cancel.js").RunCancelInput;
}

export type RemoteRunCancelResult = {
  v: 1;
  kind: "manager-run-cancel";
  requestId: string;
  runId: string;
} & (
  | { stage: "inspect"; authority: import("./run-cancel.js").RunCancelAuthority }
  | { stage: "commit"; result: import("./run-cancel.js").RunCancelCommit }
);

/** Revoke one admitted run through its issuing host. The authenticated holder, never the body,
 * supplies the owner and attribution. The admission supplies the run's owner. */
export interface RemoteRunRevokeRequest extends Omit<RemoteRunAdmissionRequest, "kind" | "run"> {
  kind: "manager-run-revoke";
  revoke: { runId: string; reason: string };
}

/** The existing create-only marker, including on a repeated revoke. */
export interface RemoteRunRevokeResult {
  v: 1;
  kind: "manager-run-revoke";
  requestId: string;
  runId: string;
  revocation: import("./run-admission.js").RunRevocation;
}

/**
 * Closed first-attempt (and resume) driver/mediator issuance, or one served run-operator call, for
 * a registered signerless manager. Separate from `renewRunDriver`, which only renews an activated
 * attempt. The manager generates the nkeys and sends public ids only. The host authenticates the
 * registration, then derives every grant coordinate from its own stores: the immutable admission
 * (present, unrevoked, admitted on this instance), the next epoch and fencing token above its status and journal activation,
 * the holder under the registered supervisor id, and for an answer the pause the named run's journal
 * records at the named step, still waiting (for an amendment, one whose answer was accepted).
 * Delegation to the registered trusted host; the host signs only the returned grant arguments.
 */
export interface RemoteRunAttemptRequest {
  v: 1;
  kind: "manager-run-attempt";
  space: string;
  actor: string;
  instanceId: string;
  managerLifecycleUid: string;
  requestId: string;
  registrationProof: string;
  accountPublicKey: string;
  processEpoch: number;
  identities: RemoteManagerAuthorityRequest["identities"];
  /** Exactly one of `attempt` / `operator`. */
  attempt?: { runId: string; takeoverId: string; epoch: number; fencingToken: number; driverId: string; mediatorId: string;
    /** The served `run-resume` request subject, verbatim, when a caller asked for this attempt.
     *  Absent for a boot reconcile, which continues under the original admission. */
    served?: string };
  operator?: { id: string; takeoverId: string; runId?: string;
    /** The one pause an answering operator writes, named by its run and step: the host reads the
     *  pause's token off that run's journal. `amend` asks for an amendment of the answer that pause
     *  already accepted, so the host checks a settled pause instead of a waiting one. */
    answers?: { runId: string; stepKey: string; amend?: true };
    /** The served `run-answer` request subject, verbatim. Required with `answers`. */
    served?: string };
}

/** The host returns only signed JWTs for the nkeys held by the registered manager. The
 * discriminator and complete request echo bind a pair or a single operator to one call. */
export interface RemoteRunAttemptResult {
  v: 1;
  kind: "manager-run-attempt";
  space: string;
  owner: string;
  actor: string;
  instanceId: string;
  managerLifecycleUid: string;
  requestId: string;
  registrationProof: string;
  accountPublicKey: string;
  processEpoch: number;
  identities: RemoteManagerAuthorityRequest["identities"];
  attempt?: RemoteRunAttemptRequest["attempt"];
  operator?: RemoteRunAttemptRequest["operator"];
  credentials: { driver: RemoteManagerCredential; mediator: RemoteManagerCredential } | { operator: RemoteManagerCredential };
}

/** The closed set of typed manager requests the platform control door carries. Each inner request
 * keeps its existing parser, fields and result. The envelope adds only the assignment the call
 * rides on. The managed-agent kinds are not members: they mutate platform-owned storage. */
export type PlatformControlInnerRequest =
  | RemoteManagerAuthorityRequest
  | RemoteManagerMaintenanceRequest
  | RemoteRetainedAgentValidationRequest
  | RemoteManagerGoalIndexScanRequest
  | RemoteManagerAdminAuthorizationRequest
  | RemoteRunAdmissionRequest
  | RemoteRunSubmissionRequest
  | RemoteRunAttemptRequest;

/** Closed envelope for one platform control door call. It names no profile, permission, subject,
 * TTL, claim or IdP token. The host derives the owner and every grant; nothing here is an identity
 * assertion. The inner request keeps its own operation-specific coordinates. */
export interface PlatformControlAuthorityRequest<R extends PlatformControlInnerRequest = PlatformControlInnerRequest> {
  v: 1;
  kind: "platform-control-authority";
  space: string;
  /** The assigned data account. It must equal the serving authority context's account and the
   * assignment's account, and on a renewal the inner request's `accountPublicKey`. */
  accountPublicKey: string;
  /** The assignment revision this control process was started under. Any other value is refused. */
  assignmentRevision: number;
  request: R;
}

export type PlatformControlAuthorityResult<R extends PlatformControlInnerRequest> =
  R extends RemoteManagerAuthorityRequest ? RemoteManagerAuthorityMaterial
  : R extends RemoteManagerMaintenanceRequest ? RemoteManagerMaintenanceResult
  : R extends RemoteRetainedAgentValidationRequest ? RemoteRetainedAgentValidationAnswer
  : R extends RemoteManagerGoalIndexScanRequest ? RemoteManagerGoalIndexScanResult
  : R extends RemoteManagerAdminAuthorizationRequest ? RemoteManagerAdminAuthorizationResult
  : R extends RemoteRunAdmissionRequest ? RemoteRunAdmissionResult
  : R extends RemoteRunSubmissionRequest ? RemoteRunSubmissionResult
  : R extends RemoteRunAttemptRequest ? RemoteRunAttemptResult
  : never;

/** One platform-run control manager assigned to one account. The platform backend is its only
 * writer, and an account has at most one current row. The authority context reads it fresh for
 * every platform control door call and never caches it. */
export interface PlatformControlAssignment {
  v: 1;
  space: string;
  accountPublicKey: string;
  /** The platform's protected, stable control instance id. Reused across every restart. */
  instanceId: string;
  /** The control instance's manager lifecycle UID. Reused across every restart. */
  lifecycleUid: string;
  /** The manager instance this control instance replaces, from the backend's protected mapping.
   * The door only reads its registration and gate; it never writes them. */
  predecessorInstanceId?: string;
  assignmentRevision: number;
  state: "assigned" | "revoked";
}

/** The launch a user asks for. It is the enrollment target without the token digest: the user
 * never sees the agent's token, and the holder that generates it adds only the digest. */
export type DelegatedUserLaunchTarget = Omit<RemoteManagedAgentEnrollmentRequest["target"], "tokenHash">;

/** One operation on one target. There is no list form and no wildcard. */
export type DelegatedUserIntentOperation =
  | { operation: "launch"; target: DelegatedUserLaunchTarget }
  | { operation: "retire"; target: RemoteManagedAgentPrepareRetirementRequest["target"] };

/** Upper bound on an intent's life, enforced by the host at admission and at execution. */
export const DELEGATED_USER_INTENT_MAX_TTL_SECONDS = 300;

/** Closed request a signed-in user sends on the host's authenticated human route. It carries no
 * owner, scope, IdP field, lifecycle UID of the holder, serve epoch, profile or lifetime. The host
 * derives the owner from the verified IdP subject and binds every holder coordinate itself. */
export interface DelegatedUserIntentRequest {
  v: 1;
  kind: "delegated-user-intent";
  space: string;
  /** The user's own actor. Its fresh ledger row admits the intent, and its principal becomes the
   * launched agent's ledger `parent`, as the spawner principal does on a user's own spawn. */
  actor: string;
  /** The account the user means. It must equal the serving authority context's account. */
  accountPublicKey: string;
  /** The platform control instance the user asks to execute it. */
  instanceId: string;
  requestId: string;
  intent: DelegatedUserIntentOperation;
}

/** The host's answer to the user. Every coordinate is host-observed at admission. */
export interface DelegatedUserIntentAdmission {
  v: 1;
  kind: "delegated-user-intent";
  space: string;
  owner: string;
  /** The user's own actor that admitted the intent. It is never the target's actor. */
  actor: string;
  requestId: string;
  /** Host-generated with `mintLifecycleUid`. Never caller-selected. */
  intentId: string;
  accountPublicKey: string;
  instanceId: string;
  managerLifecycleUid: string;
  assignmentRevision: number;
  /** The holder's gate process epoch at admission. Null only for a retirement admitted while the
   * launching holder is gone. */
  serveEpoch: number | null;
  intent: DelegatedUserIntentOperation;
  /** ISO time, at most DELEGATED_USER_INTENT_MAX_TTL_SECONDS after admission. */
  expiresAt: string;
}

/** Closed request the holder sends to execute one admitted intent. It names the intent and the one
 * target it expects, and nothing the user did not already fix. */
export interface RemoteDelegatedUserIntentExecutionRequest {
  v: 1;
  kind: "manager-delegated-user-intent-execution";
  space: string;
  /** The shipped request builders' envelope constant. It keys the registration proof and is never
   * read as a ledger principal. */
  actor: "cli";
  accountPublicKey: string;
  assignmentRevision: number;
  instanceId: string;
  managerLifecycleUid: string;
  requestId: string;
  registrationProof: string;
  serveEpoch: number;
  identities: RemoteManagerAuthorityRequest["identities"];
  intentId: string;
  execute:
    | { operation: "launch"; target: { actor: string; tokenHash: string } }
    | { operation: "retire"; target: RemoteManagedAgentPrepareRetirementRequest["target"] };
}

export type RemoteDelegatedUserIntentExecutionResult =
  | {
      v: 1;
      kind: "manager-delegated-user-intent-execution";
      operation: "launch";
      space: string;
      instanceId: string;
      managerLifecycleUid: string;
      requestId: string;
      serveEpoch: number;
      intentId: string;
      /** The hosted enrollment's material, unchanged. `material.owner` is the intent's `u_` owner. */
      material: RemoteManagedAgentEnrollmentResult["material"];
      runtimeIntent?: { state: "reserved" };
    }
  | {
      v: 1;
      kind: "manager-delegated-user-intent-execution";
      operation: "retire";
      space: string;
      instanceId: string;
      managerLifecycleUid: string;
      requestId: string;
      intentId: string;
      target: RemoteManagedAgentPrepareRetirementRequest["target"];
      /** managedRetirementOpId(target.lifecycleUid), recomputed by the host. */
      opId: string;
      retired: boolean;
    };

function parseOperation(raw: unknown, what: string, field: string): { operation: "launch" | "retire"; target: unknown } {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).sort().join(",") !== "operation,target")
    enrollmentError(what, `${field} must be exactly { operation, target }`);
  const { operation, target } = raw as { operation: unknown; target: unknown };
  if (operation !== "launch" && operation !== "retire") enrollmentError(what, `${field}.operation must be "launch" or "retire"`);
  return { operation, target };
}

function parseAccountPublicKey(value: unknown, what: string): string {
  if (!isAccountNkey(value)) enrollmentError(what, "requires an account public key");
  return value;
}

/** Parse the user's intent request without retaining unknown input fields. An `owner`, `idpToken`,
 *  `scope`, `serveEpoch` or `tokenHash` field is refused, never ignored. */
export function parseDelegatedUserIntentRequest(raw: unknown): DelegatedUserIntentRequest {
  const what = "delegated user intent";
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) enrollmentError(what, "must be an object");
  const o = raw as Record<string, unknown>;
  const allowed = new Set(["v", "kind", "space", "actor", "accountPublicKey", "instanceId", "requestId", "intent"]);
  for (const key of Object.keys(o))
    if (!allowed.has(key)) enrollmentError(what, `carries unknown field ${JSON.stringify(key)} (the protocol is closed)`);
  const { space, actor, instanceId, requestId } = parseBaseRequestEnvelope(o, "delegated-user-intent", what);
  const intent = parseOperation(o.intent, what, "intent");
  return {
    v: 1,
    kind: "delegated-user-intent",
    space,
    actor,
    accountPublicKey: parseAccountPublicKey(o.accountPublicKey, what),
    instanceId,
    requestId,
    intent: intent.operation === "launch"
      ? { operation: "launch", target: parseLaunchTarget(intent.target, what, false) }
      : { operation: "retire", target: parseRetirementTarget(intent.target, what) },
  };
}

/** Parse the holder's execution request without retaining unknown input fields. Its envelope is the
 *  managed-agent envelope with the `"cli"` actor constant, plus the account, revision and intent. */
export function parseRemoteDelegatedUserIntentExecutionRequest(raw: unknown): RemoteDelegatedUserIntentExecutionRequest {
  const what = "delegated user intent execution";
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) enrollmentError(what, "must be an object");
  const o = raw as Record<string, unknown>;
  const allowed = new Set([
    "v", "kind", "space", "actor", "accountPublicKey", "assignmentRevision", "instanceId", "managerLifecycleUid",
    "requestId", "registrationProof", "serveEpoch", "identities", "intentId", "execute",
  ]);
  for (const key of Object.keys(o))
    if (!allowed.has(key)) enrollmentError(what, `carries unknown field ${JSON.stringify(key)} (the protocol is closed)`);
  const envelope = parseManagedAgentEnvelope(o, what, "manager-delegated-user-intent-execution");
  if (envelope.actor !== "cli") enrollmentError(what, 'actor must be the envelope constant "cli"');
  if (typeof o.assignmentRevision !== "number" || !Number.isSafeInteger(o.assignmentRevision) || o.assignmentRevision < 0)
    enrollmentError(what, "assignmentRevision must be a non-negative safe integer");
  if (typeof o.intentId !== "string") enrollmentError(what, "requires an intentId");
  assertLifecycleToken(o.intentId, `${what} intentId`);
  const execute = parseOperation(o.execute, what, "execute");
  let parsed: RemoteDelegatedUserIntentExecutionRequest["execute"];
  if (execute.operation === "launch") {
    const t = execute.target;
    if (t === null || typeof t !== "object" || Array.isArray(t) || Object.keys(t).sort().join(",") !== "actor,tokenHash")
      enrollmentError(what, "execute.target must be exactly { actor, tokenHash } for a launch");
    const { actor, tokenHash } = t as { actor: unknown; tokenHash: unknown };
    if (typeof actor !== "string") enrollmentError(what, "execute.target requires an actor");
    parsed = { operation: "launch", target: { actor: assertValidOwnerToken(actor), tokenHash: parseTokenHash(tokenHash, what) } };
  } else {
    parsed = { operation: "retire", target: parseRetirementTarget(execute.target, what) };
  }
  return {
    v: 1,
    kind: "manager-delegated-user-intent-execution",
    ...envelope,
    actor: "cli",
    accountPublicKey: parseAccountPublicKey(o.accountPublicKey, what),
    assignmentRevision: o.assignmentRevision,
    intentId: o.intentId,
    execute: parsed,
  };
}

/** Bind the host's untrusted execution answer to the request that produced it. The result is closed,
 *  echoes every request coordinate, and names the requested operation's own target. */
export function parseRemoteDelegatedUserIntentExecutionResult(
  raw: unknown,
  request: RemoteDelegatedUserIntentExecutionRequest,
): RemoteDelegatedUserIntentExecutionResult {
  const what = "delegated user intent execution result";
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${what} must be an object`);
  const r = raw as Record<string, unknown>;
  const common = ["v", "kind", "operation", "space", "instanceId", "managerLifecycleUid", "requestId", "intentId"];
  const allowed = new Set(request.execute.operation === "launch"
    ? [...common, "serveEpoch", "material", "runtimeIntent"]
    : [...common, "target", "opId", "retired"]);
  for (const key of Object.keys(r))
    if (!allowed.has(key)) throw new Error(`${what} carries unknown field ${JSON.stringify(key)} (the protocol is closed)`);
  if (r.v !== 1 || r.kind !== request.kind || r.operation !== request.execute.operation || r.space !== request.space ||
      r.instanceId !== request.instanceId || r.managerLifecycleUid !== request.managerLifecycleUid ||
      r.requestId !== request.requestId || r.intentId !== request.intentId)
    throw new Error(`${what} returned different operation, lifecycle, request or intent coordinates`);
  if (request.execute.operation === "retire") {
    const want = request.execute.target;
    const t = r.target as Record<string, unknown> | null | undefined;
    if (t === null || typeof t !== "object" || Array.isArray(t) || Object.keys(t).sort().join(",") !== "actor,lifecycleUid,owner" ||
        t.owner !== want.owner || t.actor !== want.actor || t.lifecycleUid !== want.lifecycleUid ||
        r.opId !== managedRetirementOpId(want.lifecycleUid))
      throw new Error(`${what} returned another retirement target or operation id`);
    if (typeof r.retired !== "boolean") throw new Error(`${what} requires a boolean retired`);
    return r as unknown as RemoteDelegatedUserIntentExecutionResult;
  }
  if (r.serveEpoch !== request.serveEpoch) throw new Error(`${what} returned another serve epoch`);
  if (r.runtimeIntent !== undefined && JSON.stringify(r.runtimeIntent) !== '{"state":"reserved"}')
    throw new Error(`${what} returned a runtimeIntent other than { state: "reserved" }`);
  const m = r.material as Record<string, unknown> | null | undefined;
  const materialKeys = m !== null && typeof m === "object" && !Array.isArray(m) ? Object.keys(m).filter(key => key !== "rootExpiresAt" && key !== "channelProfile").sort().join(",") : "";
  const materialClosed = materialKeys === "actor,agentBearerExchangeUrl,allowPublish,allowSubscribe,lifecycleUid,owner,sentinelCreds,subscribe";
  if (m === null || typeof m !== "object" || Array.isArray(m) || !materialClosed)
    throw new Error(`${what} returned non-closed material`);
  parseOptionalRootExpiresAt(m.rootExpiresAt, "managed agent enrollment material");
  if (Object.hasOwn(m, "channelProfile") && m.channelProfile !== "service-checked")
    throw new Error(`${what} returned an unsupported channel profile. Update the issuer and Manager before starting this agent.`);
  if (m.actor !== request.execute.target.actor)
    throw new Error(`${what} returned actor "${String(m.actor)}", not the requested "${request.execute.target.actor}"`);
  if (typeof m.owner !== "string") throw new Error(`${what} material requires an owner`);
  assertDerivedOwnerToken(m.owner);
  if (typeof m.lifecycleUid !== "string") throw new Error(`${what} material requires a lifecycleUid`);
  assertLifecycleToken(m.lifecycleUid, `${what} material lifecycleUid`);
  for (const key of ["sentinelCreds", "agentBearerExchangeUrl"]) {
    const value = m[key];
    if (typeof value !== "string" || value.length === 0) throw new Error(`${what} material requires a non-empty ${key}`);
  }
  for (const key of ["subscribe", "allowSubscribe", "allowPublish"]) {
    const list = m[key];
    if (!Array.isArray(list) || !list.every((value) => typeof value === "string" && value.length > 0))
      throw new Error(`${what} material carries an invalid ${key} list`);
  }
  return r as unknown as RemoteDelegatedUserIntentExecutionResult;
}
