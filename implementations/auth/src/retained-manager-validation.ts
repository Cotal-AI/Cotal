import {
  EpEnvelopeError,
  assertDerivedOwnerToken,
  assertLifecycleToken,
  assertPrincipalOwnerToken,
  assertValidOwnerToken,
  remoteManagerActors, remoteManagerServePrincipal,
  parseRemoteManagerEnvelope,
  type EpGateState,
  type LifecycleMapping,
  type RemoteRetainedAgentRefusalReason,
  type RemoteRetainedAgentRefusalResult,
  type RemoteRetainedAgentValidationRequest,
  type RemoteRetainedAgentValidationResult,
  type RetainedAgentAuthority,
} from "@cotal-ai/core";
import { createHmac, timingSafeEqual } from "node:crypto";
import { chatSessionAliasPresent } from "./chat-session-row.js";
import { findManagedActor } from "./ledger.js";
import { readRevocationTombstone } from "./managed-revocations.js";
import type { ObserveManagerGate } from "./managed-agent-enrollment.js";
import { ManagerAuthorityDenied, type ManagerAuthorityDenialKind } from "./manager-authority-denial.js";
import { requireManagerAuthorityHolder, type ManagerAuthorityHolder } from "./platform-control.js";

/** Host-authenticated, stateless proof for one activated manager registration. The account signing
 * seed is already held by the host authority plane and never crosses this seam. */
export function remoteManagerCurrentRegistrationProof(
  secret: string | Uint8Array,
  owner: string,
  request: Pick<RemoteRetainedAgentValidationRequest, "space" | "actor" | "instanceId" | "managerLifecycleUid" | "identities">,
  current: { registrationRevision: number; processEpoch: number },
): string {
  const payload = JSON.stringify({
    v: 1,
    kind: "manager-current-registration",
    space: request.space,
    owner,
    actor: request.actor,
    instanceId: request.instanceId,
    lifecycleUid: request.managerLifecycleUid,
    actors: remoteManagerActors(request.instanceId),
    identities: request.identities,
    registrationRevision: current.registrationRevision,
    processEpoch: current.processEpoch,
  });
  return `sha256:${createHmac("sha256", secret).update("cotal/manager-current-registration/v1\0").update(payload).digest("hex")}`;
}

/** The one comparison of a manager gate's recorded principal with the caller's serve principal. */
export function assertManagerGatePrincipal(gate: Pick<EpGateState, "principal">, instanceId: string, owner: string, what: string): void {
  const servePrincipal = remoteManagerServePrincipal(owner, instanceId);
  if (gate.principal !== servePrincipal)
    throw new ManagerAuthorityDenied("instance-owned-by-another", `${what} gate belongs to ${gate.principal}, not serve principal ${servePrincipal}`);
}

/** A retired manager gate is terminal: nothing is issued against it again. A `refusal` names the
 *  caller's own next step beside the same sentence. */
export function assertManagerGateNotRetired(gate: Pick<EpGateState, "state">, instanceId: string, what: string, refusal?: ManagerAuthorityDenialKind): void {
  if (gate.state !== "retired") return;
  const reason = `${what} found the manager gate for instance ${instanceId} retired; a retired instance is never issued again`;
  throw refusal !== undefined ? new ManagerAuthorityDenied(refusal, reason) : new EpEnvelopeError("failed-precondition", reason);
}

/**
 * The gate half of the current-registration check, on a gate the door has observed: open, then the
 * owner's serve principal, then the current epoch (#3495). The retirement policy calls it alone,
 * because its request binds the lifecycle proof rather than the current-registration proof.
 * Package-internal: not exported from the package index.
 */
export function assertCurrentManagerGate<G extends Pick<EpGateState, "state" | "principal" | "processEpoch">>(
  gate: G | null,
  instanceId: string,
  epoch: number | undefined,
  owner: string,
  what: string,
): G {
  if (!gate || gate.state !== "open")
    throw new EpEnvelopeError("failed-precondition", `${what} found no current open manager gate for instance ${instanceId}`);
  assertManagerGatePrincipal(gate, instanceId, owner, what);
  if (epoch !== undefined && gate.processEpoch !== epoch)
    throw new EpEnvelopeError("conflict", `${what} serve epoch ${epoch} is stale; current is ${gate.processEpoch}`);
  return gate;
}

/**
 * THE current-registration check, run by every manager door after its own space, scope and target
 * checks (#2896): an open gate, then the owner's serve principal, then the current epoch, then the
 * proof, compared in constant time. The doors carried hand copies, and two had drifted in order and
 * comparison. `epoch` is absent only for a manager-service `renew`, whose request carries none
 * (SPEC 13.6); the proof binds the gate's epoch, so a stale one is refused as a proof mismatch.
 * Package-internal: not exported from the package index.
 */
export async function assertCurrentManagerRegistration(
  request: Pick<RemoteRetainedAgentValidationRequest, "space" | "actor" | "instanceId" | "managerLifecycleUid" | "identities"> & { registrationProof?: string },
  epoch: number | undefined,
  args: { owner: string; proofSecret: string | Uint8Array; observeManagerGate: ObserveManagerGate },
  what: string,
): Promise<NonNullable<Awaited<ReturnType<ObserveManagerGate>>>> {
  const gate = assertCurrentManagerGate(await args.observeManagerGate(request.instanceId), request.instanceId, epoch, args.owner, what);
  const presented = Buffer.from(request.registrationProof ?? "");
  const expected = Buffer.from(remoteManagerCurrentRegistrationProof(args.proofSecret, args.owner, request, gate));
  if (presented.length !== expected.length || !timingSafeEqual(presented, expected))
    throw new EpEnvelopeError("permission-denied", `${what} proof does not match current host registration`);
  return gate;
}

function requestError(what: string): never {
  throw new EpEnvelopeError("bad-request", `manager retained-agent validation request ${what}`);
}

/** Parse the secret-bearing retained-validation request without retaining unknown input fields.
 * `allowPlatform` admits a platform `p_…` target owner, for the platform control holder only
 * (SPEC 13.1); the holder's owner-equality check still decides whether that target is its own. */
export function parseRemoteRetainedAgentValidationRequest(raw: unknown, opts: { allowPlatform?: boolean } = {}): RemoteRetainedAgentValidationRequest {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) requestError("must be an object");
  const o = raw as Record<string, unknown>;
  const allowed = new Set([
    "v", "kind", "space", "actor", "instanceId", "managerLifecycleUid", "requestId",
    "registrationProof", "serveEpoch", "identities", "target", "actorToken", "sentinelCreds", "includeRootExpiresAt",
  ]);
  for (const key of Object.keys(o)) if (!allowed.has(key)) requestError(`carries unknown field ${JSON.stringify(key)} (the protocol is closed)`);
  if (Object.hasOwn(o, "includeRootExpiresAt") && typeof o.includeRootExpiresAt !== "boolean")
    requestError("includeRootExpiresAt must be a boolean");
  const envelope = parseRemoteManagerEnvelope(o, "manager-retained-agent-validation", "manager retained-agent validation");
  for (const key of ["actorToken", "sentinelCreds"] as const)
    if (typeof o[key] !== "string" || o[key].length === 0) requestError(`requires non-empty ${key}`);
  if ((o.actorToken as string).length > 4096 || (o.sentinelCreds as string).length > 16 * 1024)
    requestError("secret material exceeds its bounded wire size");
  if (typeof o.serveEpoch !== "number" || !Number.isSafeInteger(o.serveEpoch) || o.serveEpoch < 0)
    requestError("serveEpoch must be a non-negative safe integer");

  const target = o.target;
  if (target === null || typeof target !== "object" || Array.isArray(target) ||
      Object.keys(target as object).sort().join(",") !== "actor,lifecycleUid,owner")
    requestError("target must be exactly { owner, actor, lifecycleUid }");
  const t = target as Record<string, unknown>;
  if (typeof t.owner !== "string" || typeof t.actor !== "string" || typeof t.lifecycleUid !== "string")
    requestError("target must contain string owner, actor, and lifecycleUid");
  const parsedTarget = {
    owner: opts.allowPlatform ? assertPrincipalOwnerToken(t.owner, { allowPlatform: true }) : assertDerivedOwnerToken(t.owner),
    actor: assertValidOwnerToken(t.actor),
    lifecycleUid: assertLifecycleToken(t.lifecycleUid, "manager retained validation target lifecycleUid"),
  };

  return {
    v: 1,
    kind: "manager-retained-agent-validation",
    ...envelope,
    serveEpoch: o.serveEpoch,
    target: parsedTarget,
    actorToken: o.actorToken as string,
    sentinelCreds: o.sentinelCreds as string,
    ...(typeof o.includeRootExpiresAt === "boolean" ? { includeRootExpiresAt: o.includeRootExpiresAt } : {}),
  };
}

export type AuthorizeRemoteRetainedAgentValidationArgs = ManagerAuthorityHolder & {
  request: RemoteRetainedAgentValidationRequest;
  space: string;
  proofSecret: string | Uint8Array;
  observeManagerGate: ObserveManagerGate;
};

/** Host policy authorizing one fresh, non-minting retained-agent continuity validation. */
export async function authorizeRemoteRetainedAgentValidation(
  args: AuthorizeRemoteRetainedAgentValidationArgs,
): Promise<RemoteRetainedAgentValidationRequest> {
  const r = parseRemoteRetainedAgentValidationRequest(args.request, { allowPlatform: args.holder === "platform" });
  if (r.space !== args.space)
    throw new EpEnvelopeError("permission-denied", `manager retained-agent validation request names space ${r.space}, not this host space ${args.space}`);
  requireManagerAuthorityHolder(args, r.instanceId, 'manager retained-agent validation needs scope "supervise"; spawn/admin do not imply it');
  if (r.target.owner !== args.owner)
    throw new EpEnvelopeError("permission-denied", `manager retained-agent validation may target only its authenticated owner ${args.owner}, not ${r.target.owner}`);
  await assertCurrentManagerRegistration(r, r.serveEpoch, args, "manager retained-agent validation");
  return r;
}

/** Build the closed non-secret result after the fixed host provider validation succeeds. */
export function completeRemoteRetainedAgentValidation(
  r: RemoteRetainedAgentValidationRequest,
  owner: string,
  authority: RetainedAgentAuthority,
): RemoteRetainedAgentValidationResult {
  if (authority.owner !== r.target.owner || authority.actor !== r.target.actor || authority.lifecycleUid !== r.target.lifecycleUid)
    throw new EpEnvelopeError("conflict", "manager retained-agent validation host returned a replacement principal or lifecycle");
  return {
    v: 1,
    kind: "manager-retained-agent-validation",
    space: r.space,
    owner,
    actor: r.actor,
    instanceId: r.instanceId,
    managerLifecycleUid: r.managerLifecycleUid,
    requestId: r.requestId,
    registrationProof: r.registrationProof,
    serveEpoch: r.serveEpoch,
    target: r.target,
    authority,
  };
}
/** Leader-served lifecycle-head reader for retained-agent refusal classification. Returns `undefined`
 *  only on confirmed not-found; any read, parse, or deletion-marker fault must throw. */
export type ReadRetainedLifecycleHead = (owner: string, actor: string) => Promise<LifecycleMapping | undefined>;

/** Decide whether an already-authorized retained-agent validation request has a confirmed typed
 *  refusal before any token comparison. Every read error, chat alias, row at the target lifecycle,
 *  active or retiring head without a row, or contradiction returns `undefined` so the caller stays
 *  on the untyped refusal sentence. */
export async function classifyRemoteRetainedAgentRefusal(
  dir: string,
  target: RemoteRetainedAgentValidationRequest["target"],
  readLifecycleHead: ReadRetainedLifecycleHead,
): Promise<RemoteRetainedAgentRefusalReason | undefined> {
  let row: ReturnType<typeof findManagedActor>;
  let tombstone: ReturnType<typeof readRevocationTombstone>;
  try {
    if (chatSessionAliasPresent(dir, target.owner, target.actor)) return undefined;
    row = findManagedActor(dir, target.owner, target.actor);
    tombstone = readRevocationTombstone(dir, target.owner, target.actor, target.lifecycleUid);
  } catch {
    return undefined;
  }
  if (row !== undefined && row.lifecycleUid === target.lifecycleUid) return undefined;
  let head: LifecycleMapping | undefined;
  try {
    head = await readLifecycleHead(target.owner, target.actor);
  } catch {
    return undefined;
  }
  if (row !== undefined) {
    if (!row.lifecycleUid) return undefined;
    if (head !== undefined && head.lifecycleUid === target.lifecycleUid && head.state === "active") return undefined;
    return "superseded";
  }
  if (head !== undefined && head.lifecycleUid === target.lifecycleUid && head.state === "retired") return "retired";
  if (tombstone !== undefined) {
    if (head !== undefined && head.lifecycleUid !== target.lifecycleUid) return undefined;
    return "revoked";
  }
  if (head === undefined) return "unknown-lifecycle";
  return undefined;
}

/** Build the closed non-secret refusal result after owner-limited Manager authorization. */
export function completeRemoteRetainedAgentRefusal(
  r: RemoteRetainedAgentValidationRequest,
  owner: string,
  reason: RemoteRetainedAgentRefusalReason,
): RemoteRetainedAgentRefusalResult {
  return {
    v: 1,
    kind: "manager-retained-agent-refusal",
    space: r.space,
    owner,
    actor: r.actor,
    instanceId: r.instanceId,
    managerLifecycleUid: r.managerLifecycleUid,
    requestId: r.requestId,
    registrationProof: r.registrationProof,
    serveEpoch: r.serveEpoch,
    target: r.target,
    reason,
  };
}

/** One auth-host audit line per typed refusal; carries no secret. */
export function retainedAgentRefusalAuditLine(refusal: RemoteRetainedAgentRefusalResult): string {
  return `auth-service: refused retained-agent validation: seat=${refusal.target.owner}.${refusal.target.actor} lifecycle=${refusal.target.lifecycleUid} reason=${refusal.reason}`;
}

export const LOCAL_RETAINED_EXPIRY_PATH = "/managed-lifecycle/retained-expiry";
export const LOCAL_RETAINED_STATUS_PATH = "/managed-lifecycle/retained-status";
