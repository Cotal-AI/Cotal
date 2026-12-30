/**
 * Host policy for the two remote managed-agent lifecycle operations (#1972 §3.4).
 *
 * Both helpers answer ONE question: may this remote manager, at this instant, ask the host to
 * enroll or release a managed agent under the authenticated owner? They mint nothing, write
 * nothing, and touch no storage. The host platform that intercepts the request owns every state
 * mutation (the database row, the durables, the ledger grant) and calls one of these first.
 *
 * The guards are the same family the retained-agent validation door already enforces, because the
 * threat is the same: a participant holding a stale credential, a foreign gate, or a replayed proof
 * must not be able to reach the host's writers. `supervise` is required explicitly — `spawn` and
 * `admin` are ordinary agent capabilities and must never imply supervision of a manager lifecycle.
 */
import {
  EpEnvelopeError,
  isIssuedCaller,
  managedRetirementOpId,
  parseEpSubject,
  principalKey,
  runDriverCaller,
  parseRemoteManagedAgentEnrollmentRequest,
  parseRemoteManagedAgentPrepareRetirementRequest,
  parseRemoteManagedAgentRuntimeCreateRequest,
  parseRemoteManagedAgentRuntimeStatusRequest,
  type EpCaller,
  type EpGateState,
  type RemoteManagedAgentEnrollmentRequest,
  type RemoteManagedAgentPrepareRetirementRequest,
  type RemoteManagedAgentRuntimeCreateRequest,
  type RemoteManagedAgentRuntimeStatusRequest,
  type RunAdmission,
  type RunDelegation,
} from "@cotal-ai/core";
import type { ParentAdmission } from "./managed-parent-edge.js";
import { runParentAdmissionKey } from "./managed-parent-admission.js";
import { ledgerAuthorizeGrant } from "./ledger.js";
import { admittingCommand } from "./session-transfer-names.js";
import { assertCurrentManagerRegistration } from "./retained-manager-validation.js";

/** The live manager gate the host observes for itself. A null answer is an absent registration. */
export type ObserveManagerGate = (instanceId: string) => Promise<Pick<EpGateState, "state" | "principal" | "processEpoch" | "registrationRevision"> | null>;

export interface AuthorizeRemoteManagedAgentEnrollmentArgs {
  request: RemoteManagedAgentEnrollmentRequest;
  space: string;
  owner: string;
  scope: string[];
  proofSecret: string | Uint8Array;
  observeManagerGate: ObserveManagerGate;
}

/** Host policy authorizing one fresh managed-agent enrollment. Returns the parsed request so the
 *  caller consumes the validated copy rather than the raw body it received. */
export async function authorizeRemoteManagedAgentEnrollment(
  args: AuthorizeRemoteManagedAgentEnrollmentArgs,
): Promise<RemoteManagedAgentEnrollmentRequest> {
  const r = parseRemoteManagedAgentEnrollmentRequest(args.request);
  if (r.space !== args.space)
    throw new EpEnvelopeError("permission-denied", `enrollment request names space ${r.space}, not host space ${args.space}`);
  if (!args.scope.includes("supervise"))
    throw new EpEnvelopeError("permission-denied", 'managed agent enrollment needs scope "supervise"; spawn/admin do not imply it');
  await assertCurrentManagerRegistration(r, r.serveEpoch, args, "manager enrollment");
  return r;
}

/** The caller of the start that a hosted enrollment names, and whether it came on the dedicated ingress. The start is a
 *  request for the enrolling command that this instance serves, from a caller of the manager's own owner. A start sent to
 *  any instance (route `one`) names none in its subject, so for it the instance is not compared. An enrollment asks this
 *  before it takes the start, so it cannot use up one of another owner or one sent to another instance by name. */
export function servedStart(r: RemoteManagedAgentEnrollmentRequest, served: string, owner: string): { caller: EpCaller; dedicated: boolean } {
  const command = admittingCommand(r), parsed = parseEpSubject(served);
  const dedicated = command === "spawn" && parsed?.plane === "request" && parsed.command === "live-spawn";
  if (!served.startsWith(`cotal.${r.space}.`) || parsed === null || parsed.plane !== "request" || parsed.endpoint !== "manager"
    || (parsed.command !== command && !dedicated) || parsed.target !== null || (parsed.route === "inst" && parsed.instanceId !== r.instanceId))
    throw new EpEnvelopeError("permission-denied", `a hosted enrollment's spawn must name a manager ${command} request served on this instance`);
  if (parsed.caller.owner !== owner)
    throw new EpEnvelopeError("permission-denied", "a helper is enrolled only for a spawn asked for by a caller of the manager's own owner");
  return { caller: parsed.caller, dedicated };
}

/** Refuse a start that the driver of the run it names did not send. */
export function assertRunDriver(runId: string, owner: string, caller: EpCaller): void {
  const driver = runDriverCaller(runId, owner);
  if (driver.owner !== caller.owner || driver.actor !== caller.actor || driver.uid !== caller.uid)
    throw new EpEnvelopeError("permission-denied", `the spawn request was not sent by run ${runId}'s driver`);
}

/** Who a hosted enrollment's helper is delegated by (SPEC 13.6): the parent its managed row records,
 *  whose current grant the ledger walk bounds it by. With no served spawn the manager starts the
 *  helper on its own behalf and is its parent. With one, the parent is the caller this host saw
 *  publish that exact subject, so the request names no one: the broker forge-locks the caller in
 *  the subject. A run's spawn is delegated by the run's starter, and its admission's delegation
 *  bounds it as well. A subject this host did not observe, or already answered, is refused. A name of a
 *  saved session's transfer takes the same way for the request of its own command (SPEC 13.22). */
export async function resolveRemoteSpawner(args: {
  request: RemoteManagedAgentEnrollmentRequest;
  owner: string;
  /** Takes the observation of a served spawn subject for one enrollment, named by its helper and
   *  token digest: true for the first taker and its retries, false for any other or for a subject
   *  never observed. */
  takeObserved: (subject: string, enrollment: { actor: string; tokenHash: string }) => Promise<boolean>;
  readAdmission: (runId: string) => Promise<RunAdmission | undefined>;
  liveAdmission?: import("./live-manager-admission.js").LiveManagerAdmission;
}): Promise<{ parent: string; proof?: ParentAdmission; live?: { recheck(): Promise<void>; claim(): Promise<void> };
  run?: { runId: string; starter: { owner: string; actor: string }; delegation: RunDelegation } }> {
  const r = args.request, command = admittingCommand(r);
  if (r.spawn === undefined) return { parent: principalKey(args.owner, r.actor).key };
  const { caller, dedicated } = servedStart(r, r.spawn.served, args.owner);
  if (!dedicated && !(await args.takeObserved(r.spawn.served, r.target)))
    throw new EpEnvelopeError("permission-denied", "the issuing host did not observe this spawn request within its window, or it was taken by another enrollment (SPEC 13.6)");
  if (dedicated) {
    if (!args.liveAdmission || r.spawn.runId !== undefined || !isIssuedCaller(caller))
      throw new EpEnvelopeError("permission-denied", "A dedicated spawn requires a live issued caller and cannot name a workflow driver.");
    const live = await args.liveAdmission("live-spawn", r.spawn.served, args.owner);
    return { parent: principalKey(caller.owner, caller.actor).key, live,
      proof: { caller, occurrence: { kind: "issued-spawn", subject: r.spawn.served } } };
  }
  // A transfer's name is no agent, so it records no parent admission to hand on.
  if (command !== "spawn") return { parent: principalKey(caller.owner, caller.actor).key };
  if (r.spawn.runId === undefined) return { parent: principalKey(caller.owner, caller.actor).key,
    ...(isIssuedCaller(caller) ? { proof: { caller, occurrence: { kind: "issued-spawn", subject: r.spawn.served } } } : {}) };
  const runId = r.spawn.runId;
  const admission = await args.readAdmission(runId);
  if (admission === undefined || admission.instanceId !== r.instanceId)
    throw new EpEnvelopeError("permission-denied", `run ${runId} is not admitted on this manager instance, so it has no starter to delegate a helper`);
  assertRunDriver(runId, admission.caller.owner, caller);
  const starter = { owner: admission.caller.owner, actor: admission.caller.actor };
  const initiating = admission.caller, source = admission.provenance;
  const proof: ParentAdmission | undefined = admission.delegation !== undefined && admission.space === r.space &&
    admission.endpoint === "manager" && admission.runId === runId &&
    source.kind === "issued" && isIssuedCaller(initiating) && source.ref.space === r.space && source.ref.owner === initiating.owner &&
    source.ref.actor === initiating.actor && source.ref.uid === initiating.uid && source.ref.generation === initiating.generation
    ? { caller: initiating, occurrence: { kind: "run-admission", runId, admissionDigest: runParentAdmissionKey(admission) } } : undefined;
  return {
    parent: principalKey(starter.owner, starter.actor).key,
    ...(proof ? { proof } : {}),
    // An admission written before the snapshot existed hands on nothing.
    run: { runId, starter, delegation: admission.delegation ?? { scope: [], allowSubscribe: [], allowPublish: [] } },
  };
}

export interface AuthorizeRemoteManagedAgentPrepareRetirementArgs {
  request: RemoteManagedAgentPrepareRetirementRequest;
  space: string;
  owner: string;
  scope: string[];
  proofSecret: string | Uint8Array;
  observeManagerGate: ObserveManagerGate;
}

/** Host policy authorizing one managed-agent terminal release preparation (phase P0/P1). */
export async function authorizeRemoteManagedAgentPrepareRetirement(
  args: AuthorizeRemoteManagedAgentPrepareRetirementArgs,
): Promise<RemoteManagedAgentPrepareRetirementRequest> {
  const r = parseRemoteManagedAgentPrepareRetirementRequest(args.request);
  if (r.space !== args.space)
    throw new EpEnvelopeError("permission-denied", `prepare-retirement request names space ${r.space}, not host space ${args.space}`);
  if (!args.scope.includes("supervise"))
    throw new EpEnvelopeError("permission-denied", 'managed agent prepare-retirement needs scope "supervise"; spawn/admin do not imply it');
  if (r.target.owner !== args.owner)
    throw new EpEnvelopeError("permission-denied", `prepare-retirement target owner "${r.target.owner}" does not match authenticated owner "${args.owner}"`);
  // Recomputed, never trusted: one lifecycle has exactly one terminal operation, so a caller that
  // could name a second opId could run two barriers over one head.
  const expectedOpId = managedRetirementOpId(r.target.lifecycleUid);
  if (r.opId !== expectedOpId)
    throw new EpEnvelopeError("permission-denied", `prepare-retirement opId "${r.opId}" does not match derived terminal operation "${expectedOpId}" for uid ${r.target.lifecycleUid}`);
  await assertCurrentManagerRegistration(r, r.serveEpoch, args, "manager prepare-retirement");
  return r;
}

export interface AuthorizeRemoteManagedAgentRuntimeArgs<R> {
  request: R;
  space: string;
  /** The owner the host derived from the verified login proof. Never read from the request. */
  owner: string;
  /** This machine's ledger directory. The door reads the manager actor's row itself. */
  dir: string;
  proofSecret: string | Uint8Array;
  observeManagerGate: ObserveManagerGate;
}

/** The only facts a runtime door decision carries, all verified for the current request. */
export interface RemoteManagedAgentRuntimeDecision {
  owner: string;
  instanceId: string;
  actor: string;
  target: { owner: string; actor: string; lifecycleUid: string };
}

/**
 * The shared runtime door: the enrollment door's gate, epoch, and proof checks, plus the ledger
 * grant read here rather than passed in, so no host composition can decide without it.
 */
async function authorizeRemoteManagedAgentRuntime(
  r: RemoteManagedAgentRuntimeCreateRequest | RemoteManagedAgentRuntimeStatusRequest,
  args: Omit<AuthorizeRemoteManagedAgentRuntimeArgs<unknown>, "request">,
  what: string,
): Promise<RemoteManagedAgentRuntimeDecision> {
  if (r.space !== args.space)
    throw new EpEnvelopeError("permission-denied", `${what} request names space ${r.space}, not host space ${args.space}`);
  if (r.target.owner !== args.owner)
    throw new EpEnvelopeError("permission-denied", `${what} target owner "${r.target.owner}" does not match authenticated owner "${args.owner}"`);
  let scope: string[];
  try {
    scope = ledgerAuthorizeGrant(args.dir)(args.owner, r.actor).scope ?? [];
  } catch (e) {
    throw new EpEnvelopeError("permission-denied", `${what} found no ledger grant for the manager actor: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!scope.includes("supervise"))
    throw new EpEnvelopeError("permission-denied", `${what} needs scope "supervise"; spawn/admin do not imply it`);
  await assertCurrentManagerRegistration(r, r.serveEpoch, args, what);
  return { owner: args.owner, instanceId: r.instanceId, actor: r.actor, target: { ...r.target } };
}

/**
 * Host policy deciding one hosted runtime create (class A). It touches no provider and persists
 * nothing. The host applies its own intent match and performs the create after this returns.
 */
export async function authorizeRemoteManagedAgentRuntimeCreate(
  args: AuthorizeRemoteManagedAgentRuntimeArgs<RemoteManagedAgentRuntimeCreateRequest>,
): Promise<RemoteManagedAgentRuntimeDecision> {
  return authorizeRemoteManagedAgentRuntime(parseRemoteManagedAgentRuntimeCreateRequest(args.request), args, "managed agent runtime-create");
}

/** Host policy authenticating one runtime status read. It authorizes no effect. */
export async function authorizeRemoteManagedAgentRuntimeStatus(
  args: AuthorizeRemoteManagedAgentRuntimeArgs<RemoteManagedAgentRuntimeStatusRequest>,
): Promise<RemoteManagedAgentRuntimeDecision> {
  return authorizeRemoteManagedAgentRuntime(parseRemoteManagedAgentRuntimeStatusRequest(args.request), args, "managed agent runtime-status");
}
