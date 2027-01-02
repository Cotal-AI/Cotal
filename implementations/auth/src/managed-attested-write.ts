/**
 * A fresh managed child written under an attested parent edge, in one private step.
 *
 * It verifies a manager's enrollment request, admits the observed spawn as proof, claims the proposed
 * lifecycle uid, consumes the one-time handoff, and writes the managed row with its edge. It never
 * provisions, never issues, never cleans up, never calls an ordinary grant writer, and never retries
 * under another uid. Nothing here is exported from the package, and nothing calls it.
 *
 * The steps are not one atomic action. The claim lives in the lifecycle registry, the consume in the
 * auth key-value store, and the row and its occurrence pin are two file writes. Every refusal therefore
 * carries the durable state as the function knows it, which is not the same as what the caller was told.
 */
import {
  EpEnvelopeError, assertLifecycleToken, canonicalJson, patternInAllow, resolveReadAcl, sameManagedGrantCustody,
  type EpErrorCode, type ManagedGrantCustody, type RemoteManagedAgentEnrollmentRequest,
} from "@cotal-ai/core";
import type { KV } from "@nats-io/kv";
import {
  SpawnerGrantRefusal, assertRunStarterMayStart, assertWithinRunDelegation, assertWithinSpawnerGrant, findActorUnified, loadActorLedger, withManagedGrantTransaction, type ActorRow,
} from "./ledger.js";
import { assertManagedParentContinuity, captureManagedParent, ceilingOf } from "./managed-parent-edge.js";
import { attemptReceipt, readAttemptReceipt, recordAttemptReceipt, sameReceipt } from "./managed-attempt-receipt.js";
import { chatSessionAliasPresent } from "./chat-session-row.js";
import { captureGrantOccurrence } from "./managed-parent-admission.js";
import { authorizeRemoteManagedAgentEnrollment, resolveRemoteSpawner, type ObserveManagerGate } from "./managed-agent-enrollment.js";
import { childHandoffWasConsumed } from "./managed-child-handoff.js";
import { assertRetriedStart, enrolledEdge } from "./managed-repeated-start.js";
import { matchesHostedStart, readAttestedRunAdmission, type AdmitAndConsume, type HostedParentDeps, type HostedProof } from "./managed-hosted-admission.js";
import { assertManagedReleaseAdmission, type ReleasePolicy } from "./release-policy.js";
import type { ManagedAgentDeps } from "./service-managed-agents.js";
import { chooseServiceCheckedEnrollment, recordServiceCheckedEnrollment, type LiveChannelAdmissionPolicy } from "./live-channel-admission.js";

/** Why the name of a held row can't be taken, when that row is not of the Manager that asks. Undefined when it is. */
export function heldElsewhere(held: Pick<ActorRow, "actor" | "custody">, custody: ManagedGrantCustody): string | undefined {
  return held.custody !== undefined && sameManagedGrantCustody(held.custody, custody) ? undefined
    : `the name "${held.actor}" is held by an agent that this Manager did not start; stop it where it was started, or choose another name`;
}

/** One step's durable state. `unknown` means the step ran and its outcome was not confirmed. */
export type StepState = true | false | "unknown";

/** What this invocation read as already in place before it acted: `true` found, `false` read and absent, `unknown` not read. */
export interface FoundState {
  rowHeld: StepState;
  handoffConsumed: StepState;
}

/**
 * The durable state of one attempt. Each step field describes what this invocation did: `false` means
 * this invocation did not do it, and says nothing about whether another attempt did. What an earlier
 * attempt left in place is reported only in `found`.
 */
export interface AttemptState {
  observationTaken: StepState;
  handoffPrepared: StepState;
  handoffAdmitted: StepState;
  handoffReleased: StepState;
  uidClaimed: StepState;
  handoffConsumed: StepState;
  rowWritten: StepState;
  pinWritten: StepState;
  found: FoundState;
}

/** A refusal that says what exists now. It extends the stock envelope error, so its code and sentence read as before. */
export class AttestedWriteRefusal extends EpEnvelopeError {
  constructor(code: EpErrorCode, message: string, readonly state: Readonly<AttemptState>) {
    super(code, message);
    this.name = "AttestedWriteRefusal";
  }
}

/** The narrowing a trusted embedder may propose. Every list must sit inside what the request itself asked for. */
export interface Narrower {
  capabilities?: string[];
  role?: string | null;
  subscribe?: string[];
  allowSubscribe?: string[];
  allowPublish?: string[];
  eventPayloads?: false;
}

/** The closed arguments of one write. There is no edge, parent, custody or token hash to supply. */
export interface AttestedWriteArgs {
  owner: string;
  scope: string[];
  request: RemoteManagedAgentEnrollmentRequest;
  proposed: { lifecycleUid: string; narrower?: Narrower };
}

/** The final grant the row carries: what a later provisioning step may use, and nothing wider. */
export interface FinalGrant {
  subscribe: string[];
  allowSubscribe: string[];
  allowPublish: string[];
  scope: string[];
  role?: string;
  eventPayloads?: false;
}

/** The answer: the row, whether this call wrote it, the final grant, and the durable state apart from what the caller knows. */
export interface AttestedWriteResult {
  row: ActorRow;
  wrote: boolean;
  final: FinalGrant;
  state: Readonly<AttemptState>;
}

/** What the function reads and calls. The claim is a function, so nothing here holds a registry. The spawn check is stock's own, reached through the issuer settings. */
export interface AttestedWriteDeps {
  releasePolicy?: ReleasePolicy;
  space: string;
  dir: string;
  proofSecret: string;
  observeManagerGate: ObserveManagerGate;
  takeObservedSpawnRequest(subject: string, who: { actor: string; tokenHash: string }): Promise<boolean>;
  liveAdmission?: import("./live-manager-admission.js").LiveManagerAdmission;
  readRunStarterAdmission: ManagedAgentDeps["readRunStarterAdmission"];
  parentHandoffKv: KV;
  /** The one place a handoff is admitted and consumed. The write may not import it, so the plane hands it in. */
  admitAndConsume: AdmitAndConsume;
  server: ManagedAgentDeps["server"];
  issuerAuth: ManagedAgentDeps["issuerAuth"];
  composedSourceIsLive: ManagedAgentDeps["composedSourceIsLive"];
  resolvePluginChannelState(space: string): Promise<{ enabled: boolean }>;
  claimUid(uid: string, audit: { owner: string; actor: string; mintedBy: string }): Promise<"won" | "burned">;
  serializedForAlias<T>(dir: string, owner: string, actor: string, fn: () => Promise<T>): Promise<T>;
  refuseIfFenced?: () => void;
  eventPayloadsWithheld?: boolean;
  liveChannelAdmission?: LiveChannelAdmissionPolicy;
}

/** The top-level arguments the caller may name, so an edge, parent, custody or token hash cannot ride in. */
const ARG_KEYS = new Set(["owner", "scope", "request", "proposed"]);

/** The keys of the proposed uid and narrowing. */
export const PROPOSED_KEYS = new Set(["lifecycleUid", "narrower"]);

/** The keys of the narrowing. */
export const NARROWER_KEYS = new Set(["capabilities", "role", "subscribe", "allowSubscribe", "allowPublish", "eventPayloads"]);

/** Everything the locked write needs, decided before it. */
interface Plan {
  custody: { kind: "remote-manager"; instanceId: string };
  final: FinalGrant;
  grant: { owner: string; actor: string; scope: string[]; allowSubscribe: string[]; allowPublish: string[]; role?: string };
  parent: string;
  run: Awaited<ReturnType<typeof resolveRemoteSpawner>>["run"];
  enabled: boolean;
  uid: string;
  channelProfile?: ActorRow["channelProfile"];
}

/** The state before this invocation has done or read anything. */
export function nothingWritten(): AttemptState {
  return { observationTaken: false, handoffPrepared: false, handoffAdmitted: false, handoffReleased: false, uidClaimed: false,
    handoffConsumed: false, rowWritten: false, pinWritten: false, found: { rowHeld: "unknown", handoffConsumed: "unknown" } };
}

/** A copy that later steps cannot change, `found` included. */
function snapshot(state: AttemptState): AttemptState {
  return { ...state, found: { ...state.found } };
}

/** Refuse arguments that carry anything beyond the closed set, or a uid outside the lifecycle grammar. */
function assertClosed(args: AttestedWriteArgs): void {
  const bad = (what: string): never => { throw new AttestedWriteRefusal("bad-request", `the attested write takes a closed argument set: ${what}`, nothingWritten()); };
  for (const key of Object.keys(args)) if (!ARG_KEYS.has(key)) bad(`"${key}" is not an argument`);
  for (const key of Object.keys(args.proposed ?? {})) if (!PROPOSED_KEYS.has(key)) bad(`"proposed.${key}" is not an argument`);
  for (const key of Object.keys(args.proposed?.narrower ?? {})) if (!NARROWER_KEYS.has(key)) bad(`"narrower.${key}" is not an argument`);
  try { assertLifecycleToken(args.proposed?.lifecycleUid ?? ""); }
  catch (e) { bad(e instanceof Error ? e.message : String(e)); }
}

/** True when every proposed channel is covered by `allow`, by pattern and not only by a literal entry. */
function within(allow: readonly string[], proposed: readonly string[], enabled: boolean): boolean {
  return proposed.every(channel => patternInAllow([...allow], channel, enabled));
}

/** The final grant: the request's own, narrowed. A named list must sit inside the request's, a role can only be dropped, and the event restriction can only be added. */
function finalGrant(base: Omit<FinalGrant, "subscribe">, subscribe: string[], narrower: Narrower | undefined, enabled: boolean, refuse: (why: string) => never): FinalGrant {
  const n = narrower ?? {};
  const scope = n.capabilities ?? base.scope;
  if (!scope.every(token => base.scope.includes(token))) refuse("the narrowing names a capability the request did not ask for");
  const allowSubscribe = n.allowSubscribe ?? base.allowSubscribe;
  if (!within(base.allowSubscribe, allowSubscribe, enabled)) refuse("the narrowing names a read channel the request did not ask for");
  const allowPublish = n.allowPublish ?? base.allowPublish;
  if (!within(base.allowPublish, allowPublish, enabled)) refuse("the narrowing names a post channel the request did not ask for");
  const subscribeOut = n.subscribe ?? subscribe;
  if (!within(subscribe, subscribeOut, enabled)) refuse("the narrowing names a provisioning subscription the request did not ask for");
  if (n.role !== undefined && n.role !== null && n.role !== base.role) refuse("the narrowing names a role the request did not ask for");
  if (n.eventPayloads !== undefined && n.eventPayloads !== false) refuse("the event restriction can only be added");
  let readSet: string[] = [];
  try { readSet = resolveReadAcl(subscribeOut, allowSubscribe, enabled); }
  catch (e) { refuse(e instanceof Error ? e.message : String(e)); }
  if (n.allowSubscribe !== undefined && !(readSet.length === n.allowSubscribe.length && readSet.every(channel => n.allowSubscribe!.includes(channel))))
    refuse("the narrowing names an empty read list while subscriptions are retained: the read list would resolve to the subscriptions, so it is refused rather than widened again");
  const role = n.role === null ? undefined : n.role ?? base.role;
  const restricted = n.eventPayloads === false || base.eventPayloads === false;
  return { subscribe: subscribeOut, allowSubscribe: readSet, allowPublish, scope, ...(role !== undefined ? { role } : {}), ...(restricted ? { eventPayloads: false as const } : {}) };
}

/** The deps the stock proof admission reads, and only those: the stock issuer-session check runs on the settings given here. */
function admissionDeps(deps: AttestedWriteDeps): HostedParentDeps {
  return { opts: { dir: deps.dir }, space: deps.space, server: deps.server, issuerAuth: deps.issuerAuth, composedSourceIsLive: deps.composedSourceIsLive,
    parentHandoffKv: deps.parentHandoffKv, readRunStarterAdmission: deps.readRunStarterAdmission };
}

/** Any error that left the function as something other than a refusal with state, carried as one, so no refusal omits what exists. */
function asRefusal(e: unknown, state: AttemptState): AttestedWriteRefusal {
  if (e instanceof AttestedWriteRefusal) return e;
  const code: EpErrorCode = e instanceof EpEnvelopeError ? e.code : e instanceof SpawnerGrantRefusal ? "permission-denied" : "internal";
  return new AttestedWriteRefusal(code, e instanceof Error ? e.message : String(e), snapshot(state));
}

/** The final grant of this request and everything the locked write needs from it, decided before anything is claimed. */
async function grantPlan(deps: AttestedWriteDeps, args: AttestedWriteArgs, r: RemoteManagedAgentEnrollmentRequest,
  refuse: (code: EpErrorCode, message: string) => never) {
  const { owner } = args, t = r.target;
  const { enabled } = await deps.resolvePluginChannelState(deps.space);
  let readSet: string[];
  try { readSet = resolveReadAcl(t.subscribe ?? [], t.allowSubscribe, enabled); }
  catch (e) { refuse("bad-request", e instanceof Error ? e.message : String(e)); }
  const base = { scope: t.capabilities ?? [], allowSubscribe: readSet, allowPublish: t.allowPublish ?? [],
    ...(t.role !== undefined ? { role: t.role } : {}), ...(t.eventPayloads === false ? { eventPayloads: false as const } : {}) };
  const narrowed = finalGrant(base, t.subscribe ?? [], args.proposed.narrower, enabled, why => refuse("permission-denied", why));
  const final: FinalGrant = deps.eventPayloadsWithheld === true ? { ...narrowed, eventPayloads: false } : narrowed;
  const grant = { owner, actor: t.actor, scope: final.scope, allowSubscribe: final.allowSubscribe, allowPublish: final.allowPublish, ...(final.role !== undefined ? { role: final.role } : {}) };
  return { enabled, base, final, grant };
}

/** What this request would bind: the same fields the write records at its locked write. */
const receiptOf = (deps: AttestedWriteDeps, r: RemoteManagedAgentEnrollmentRequest, uid: string, final: FinalGrant) =>
  attemptReceipt({ space: deps.space, served: r.spawn!.served, lifecycleUid: uid, tokenHash: r.target.tokenHash, instanceId: r.instanceId, managerLifecycleUid: r.managerLifecycleUid, final });

/**
 * A held row is answered to two kinds of request, and only while its edge still verifies against the parent's current grant. The first is the exact attempt that wrote
 * the row: the attempt receipt matches in every field. The second repeats that enrollment under a start of its own, because the answer was lost: the row names its token
 * digest, its Manager instance and its lifecycle, it asks for the rights the row was enrolled with, and nothing is on record for the new start. The registration proof
 * was verified a moment ago in this call. Both get the rights the row has now. Anything else holds. A row whose pin is missing is the state a crash between the two file
 * writes leaves: the row of this occurrence alone is removed, before the edge is checked, so a regranted parent never strands it; the uid stays burned and the consumed handoff stays consumed.
 */
async function reconcile(deps: AttestedWriteDeps, args: AttestedWriteArgs, r: RemoteManagedAgentEnrollmentRequest, held: ActorRow, state: AttemptState,
  refuse: (code: EpErrorCode, message: string) => never): Promise<AttestedWriteResult> {
  const t = r.target, uid = args.proposed.lifecycleUid, spawn = r.spawn!, elsewhere = heldElsewhere(held, { kind: "remote-manager", instanceId: r.instanceId });
  if (elsewhere !== undefined) refuse("conflict", elsewhere);
  const receipt = readAttemptReceipt(deps.dir, deps.space, spawn.served);
  const repeated = receipt === undefined && held.lifecycleUid === uid ? enrolledEdge(held, r) : undefined;
  if (repeated === undefined && (receipt === undefined || receipt.lifecycleUid !== held.lifecycleUid))
    refuse("conflict", `replay unresolved: no attempt-bound evidence that this write is the one that wrote the row held for "${t.actor}" at lifecycle ${held.lifecycleUid}; it is neither adopted nor answered`);
  const { enabled, final } = await grantPlan(deps, args, r, refuse);
  if (repeated !== undefined) {
    if (canonicalJson(ceilingOf(final)) !== canonicalJson(repeated.ceiling))
      refuse("conflict", `the request asks for other rights than the row held for "${t.actor}" at lifecycle ${held.lifecycleUid} was enrolled with, and this start stays held`);
    const takeObservedSpawnRequest: AttestedWriteDeps["takeObservedSpawnRequest"] = async (subject, who) => {
      state.observationTaken = "unknown";
      return state.observationTaken = await deps.takeObservedSpawnRequest(subject, who);
    };
    // No child is named, so a start with a handoff of any kind on record is refused.
    await assertRetriedStart({ ...deps, takeObservedSpawnRequest }, held, r, args.owner, null);
  } else if (receipt === undefined || !sameReceipt(receipt, receiptOf(deps, r, uid, final)))
    refuse("conflict", `the request differs from the attempt that wrote the row held for "${t.actor}" at lifecycle ${held.lifecycleUid}: a field of the attempt receipt changed, and this start stays held`);
  return withManagedGrantTransaction(deps.dir, tx => {
    const current = tx.read(args.owner, t.actor);
    const edge = current?.originalDelegation;
    if (current?.kind !== "managed-agent" || current.lifecycleUid !== uid || edge === undefined ||
        !(repeated === undefined ? matchesHostedStart(spawn, edge.occurrence) : edge.grantOccurrence === repeated.grantOccurrence))
      refuse("conflict", `the row held for "${t.actor}" carries no edge for this spawn: it is neither adopted nor answered`);
    if (captureGrantOccurrence(deps.dir, { owner: args.owner, actor: t.actor, uid })?.grantOccurrence !== edge.grantOccurrence) {
      if (current.restrictionRevision !== undefined || current.custody === undefined)
        refuse("conflict", `the row held for "${t.actor}" has no confirmed occurrence pin and is not removed`);
      const removed = tx.rollbackManagedIf(args.owner, t.actor, { lifecycleUid: uid, custody: current.custody });
      refuse("conflict", `the row for "${t.actor}" at lifecycle ${uid} had no occurrence pin (${removed}): the row of this occurrence was removed, the uid ${uid} stays burned and the handoff stays consumed, so this start is held and a new start needs a new spawn`);
    }
    assertManagedParentContinuity(tx.read, deps.space, edge, enabled, assertWithinRunDelegation, deps.dir);
    if (current.channelProfile === "service-checked") recordServiceCheckedEnrollment(deps.dir, { space: deps.space, owner: args.owner, actor: t.actor, lifecycleUid: uid });
    const { scope, allowSubscribe, allowPublish, role, eventPayloads } = current;
    const persisted: FinalGrant = { scope, allowSubscribe, allowPublish,
      subscribe: final.subscribe.filter(channel => patternInAllow(allowSubscribe, channel, enabled)),
      ...(role !== undefined ? { role } : {}), ...(eventPayloads === false ? { eventPayloads } : {}) };
    const { kind: _kind, ...row } = current;
    return { row, wrote: false, final: persisted, state: snapshot(state) };
  });
}

/** Write one fresh managed child with its attested parent edge, or refuse and say what exists. */
export async function writeAttestedManagedChild(deps: AttestedWriteDeps, args: AttestedWriteArgs): Promise<AttestedWriteResult> {
  assertClosed(args);
  const state = nothingWritten();
  try {
    deps.refuseIfFenced?.();
    const r = await authorizeRemoteManagedAgentEnrollment({ owner: args.owner, scope: args.scope, proofSecret: deps.proofSecret, space: deps.space,
      request: args.request, observeManagerGate: deps.observeManagerGate });
    if (deps.releasePolicy) await assertManagedReleaseAdmission(deps.releasePolicy, { kind: "person", owner: args.owner });
    return await deps.serializedForAlias(deps.dir, args.owner, r.target.actor, () => attempt(deps, args, r, state));
  } catch (e) {
    throw asRefusal(e, state);
  }
}

/** The steps after the request is authorized, inside the alias serialization, up to the locked write. */
async function attempt(deps: AttestedWriteDeps, args: AttestedWriteArgs, r: RemoteManagedAgentEnrollmentRequest, state: AttemptState): Promise<AttestedWriteResult> {
  const { owner } = args, t = r.target, uid = args.proposed.lifecycleUid;
  const refuse: (code: EpErrorCode, message: string) => never = (code, message) => { throw new AttestedWriteRefusal(code, message, snapshot(state)); };
  if (r.spawn === undefined) refuse("failed-precondition", "the attested write needs a served spawn: a request without one is refused, never written without its edge");
  const served = r.spawn.served;
  const held = findActorUnified(deps.dir, owner, t.actor);
  const chatHeld = chatSessionAliasPresent(deps.dir, owner, t.actor);
  state.found.rowHeld = held !== undefined || chatHeld;
  if (held?.kind === "managed-agent") return reconcile(deps, args, r, held, state, refuse);
  state.found.handoffConsumed = await childHandoffWasConsumed(deps.parentHandoffKv, deps.space, served);
  if (state.found.handoffConsumed)
    refuse("conflict", "the admitted child handoff has already been consumed: this start is held, and a retry under another uid is not a retry of it");
  if (held?.kind === "interactive") refuse("conflict", `the alias "${t.actor}" is already held by an interactive grant`);
  if (chatHeld) refuse("conflict", `the alias "${t.actor}" is already held by a chat session`);
  const { enabled, base, final, grant } = await grantPlan(deps, args, r, refuse);
  state.observationTaken = "unknown";
  const spawner = await resolveRemoteSpawner({ request: r, owner, takeObserved: deps.takeObservedSpawnRequest,
    readAdmission: runId => readAttestedRunAdmission(deps.readRunStarterAdmission, runId), liveAdmission: deps.liveAdmission });
  state.observationTaken = true;
  if (deps.releasePolicy) await assertManagedReleaseAdmission(deps.releasePolicy, { kind: "new-agent", owner, parent: spawner.parent });
  if (!matchesHostedStart(r.spawn, spawner.proof?.occurrence)) refuse("failed-precondition", "the observed spawn carries no matching parent proof");
  if (spawner.run) {
    assertRunStarterMayStart(deps.dir, spawner.run);
    assertWithinRunDelegation(spawner.run.runId, spawner.run.starter, spawner.run.delegation, grant, enabled);
  }
  assertWithinSpawnerGrant(deps.dir, { ...grant, parent: spawner.parent }, "spawn", enabled);
  const handoffChild = { grant: { owner, actor: t.actor, scope: base.scope, allowSubscribe: base.allowSubscribe, allowPublish: base.allowPublish, ...(t.role !== undefined ? { role: t.role } : {}) },
    instanceId: r.instanceId, managerLifecycleUid: r.managerLifecycleUid, enrollmentDigest: t.tokenHash, runId: r.spawn.runId ?? null };
  const channelProfile = await chooseServiceCheckedEnrollment(deps.liveChannelAdmission, { space: deps.space, owner, actor: t.actor, lifecycleUid: uid });
  const plan: Plan = { custody: { kind: "remote-manager", instanceId: r.instanceId }, final, grant, parent: spawner.parent, run: spawner.run, enabled, uid, channelProfile };
  const proof = await admitProbeClaimConsume(deps, r, plan, { handoffChild, spawner, served }, state);
  await spawner.live?.recheck();
  return write(deps, args, r, plan, proof, state);
}

/** The steps from the admission to the consume, all inside the one consume function: admit, probe the edge, check the uid holder, claim the uid, consume. Neither the claim nor the consume is atomic with the other or with the write. */
async function admitProbeClaimConsume(deps: AttestedWriteDeps, r: RemoteManagedAgentEnrollmentRequest, plan: Plan,
  from: { handoffChild: unknown; spawner: Awaited<ReturnType<typeof resolveRemoteSpawner>>; served: string }, state: AttemptState): Promise<HostedProof> {
  const refuse: (code: EpErrorCode, message: string) => never = (code, message) => { throw new AttestedWriteRefusal(code, message, snapshot(state)); };
  const { uid } = plan;
  const admitted = () => { state.handoffPrepared = state.handoffAdmitted = state.handoffReleased = true; };
  let holder: string | undefined;
  const policy = {
    probe: (proof: HostedProof) => {
      admitted();
      return captureManagedParent((owner2, actor2) => findActorUnified(deps.dir, owner2, actor2), deps.space,
        { ...plan.grant, parent: plan.parent, lifecycleUid: uid }, proof, plan.enabled, assertWithinRunDelegation, deps.dir) !== undefined;
    },
    holderCheck: () => { holder = loadActorLedger(deps.dir).find(row => row.lifecycleUid === uid)?.actor; return holder === undefined; },
    claim: async () => {
      let claimed: "won" | "burned";
      try { claimed = await deps.claimUid(uid, { owner: plan.grant.owner, actor: plan.grant.actor, mintedBy: "attested-write" }); }
      catch (e) { state.uidClaimed = "unknown"; return refuse("unavailable", `the claim of ${uid} did not complete (${e instanceof Error ? e.message : String(e)}): whether it is claimed is unknown, and this start stays held`); }
      if (claimed === "won") state.uidClaimed = true;
      return claimed;
    },
  };
  let result: Awaited<ReturnType<AdmitAndConsume>>;
  try { result = await deps.admitAndConsume(admissionDeps(deps), from.served, from.handoffChild, from.spawner, plan.grant, plan.enabled, policy); }
  catch (e) {
    if (e instanceof AttestedWriteRefusal || state.handoffReleased === true) throw e;
    state.handoffPrepared = state.handoffAdmitted = state.handoffReleased = "unknown";
    return refuse("failed-precondition", `the spawn proof was not admitted (${e instanceof Error ? e.message : String(e)}): whether the handoff records were written is unknown, and nothing is claimed or consumed`);
  }
  switch (result.outcome) {
    case "spent": state.handoffConsumed = true; return result.proof;
    case "not-admitted": state.handoffPrepared = state.handoffAdmitted = state.handoffReleased = "unknown"; return refuse("failed-precondition", "the spawn proof was not admitted: no edge can be attested");
    case "uid-refused":
      if (result.at === "probe") return refuse("failed-precondition", `no verified parent edge through an eligible chain: no uid is claimed and the handoff is admitted, not consumed`);
      if (result.at === "holderCheck") return refuse("conflict", `the proposed uid ${uid} is held by the current row of "${holder}": no uid is claimed and the handoff is admitted, not consumed`);
      return refuse("conflict", `the proposed uid ${uid} is not fresh: it is burned, and a burned uid is not an enrollment`);
    case "consume-unknown": state.handoffConsumed = "unknown"; return refuse("unavailable", `the consume did not complete (${result.error instanceof Error ? result.error.message : String(result.error)}): the uid ${uid} is claimed, whether the handoff is consumed is unknown, and this start stays held`);
    case "consume-failed": return refuse("conflict", `the admitted child handoff could not be consumed: the uid ${uid} is claimed and no row was written`);
    default: return refuse("conflict", `the admitted child handoff was already consumed by another attempt: the uid ${uid} is claimed and no row was written`);
  }
}

/** The one locked write. An undefined edge means no grant is written, even after a won claim. */
function write(deps: AttestedWriteDeps, args: AttestedWriteArgs, r: RemoteManagedAgentEnrollmentRequest, plan: Plan, proof: HostedProof, state: AttemptState): AttestedWriteResult {
  const t = r.target, claimed = `the uid ${plan.uid} is claimed and the handoff consumed`;
  const refuse: (code: EpErrorCode, message: string) => never = (code, message) => { throw new AttestedWriteRefusal(code, message, snapshot(state)); };
  try {
    return withManagedGrantTransaction(deps.dir, tx => {
      deps.refuseIfFenced?.();
      const current = tx.read(args.owner, t.actor);
      if (current !== undefined) {
        const held = current.kind === "interactive" ? `the alias "${t.actor}" is already held by an interactive grant`
          : heldElsewhere(current, plan.custody) ?? `the alias "${t.actor}" is held at lifecycle ${current.lifecycleUid}`;
        refuse("conflict", `${held}: ${claimed}, and no row was written`);
      }
      const holder = loadActorLedger(deps.dir).find(row => row.lifecycleUid === plan.uid);
      if (holder !== undefined) refuse("conflict", `the uid ${plan.uid} is held by the current row of "${holder.actor}": ${claimed}, and no row was written`);
      // The starter may have lost the right to start agents since the check before the claim (SPEC 14.8).
      if (plan.run) {
        try { assertRunStarterMayStart(deps.dir, plan.run); }
        catch (e) { refuse("permission-denied", `${e instanceof Error ? e.message : String(e)}: ${claimed}, and no row was written`); }
      }
      // Any starter may hold less than it did then, and the edge below would not say so in words that help.
      try { assertWithinSpawnerGrant(deps.dir, { ...plan.grant, parent: plan.parent }, "spawn", plan.enabled); }
      catch (e) {
        if (!(e instanceof SpawnerGrantRefusal)) throw e;
        refuse("permission-denied", `${e.message}: ${claimed}, and no row was written`);
      }
      recordAttemptReceipt(deps.dir, receiptOf(deps, r, plan.uid, plan.final));
      const child = { ...plan.grant, ...(plan.final.eventPayloads === false ? { eventPayloads: false as const } : {}),
        ...(t.label !== undefined ? { label: t.label } : {}), parent: plan.parent, lifecycleUid: plan.uid, tokenHash: t.tokenHash, custody: plan.custody };
      const edge = captureManagedParent(tx.read, deps.space, child, proof, plan.enabled, assertWithinRunDelegation, deps.dir);
      if (r.spawn === undefined || edge === undefined || !matchesHostedStart(r.spawn, edge.occurrence))
        refuse("failed-precondition", `no verified parent edge through an eligible chain: ${claimed}, and no row was written`);
      const row = tx.grantManaged(child, plan.enabled, edge, plan.channelProfile);
      state.rowWritten = true;
      if (plan.channelProfile === "service-checked") recordServiceCheckedEnrollment(deps.dir, { ...child, space: deps.space });
      state.pinWritten = "unknown";
      const pin = captureGrantOccurrence(deps.dir, { owner: args.owner, actor: t.actor, uid: plan.uid });
      if (pin?.grantOccurrence !== edge.grantOccurrence)
        refuse("unavailable", `the row for "${t.actor}" at lifecycle ${plan.uid} was written, but its occurrence pin could not be confirmed: ${claimed}; whether the pin exists is unknown, and this is not a usable enrollment`);
      state.pinWritten = true;
      return { row, wrote: true, final: plan.final, state: snapshot(state) };
    });
  } catch (e) {
    if (e instanceof AttestedWriteRefusal) throw e;
    if (state.rowWritten !== true) state.rowWritten = "unknown";
    state.pinWritten = "unknown";
    throw new AttestedWriteRefusal("unavailable", `the write did not complete (${e instanceof Error ? e.message : String(e)}): ${claimed}; whether the pin exists is unknown${state.rowWritten === true ? ", and the row was written" : ", and so is whether the row exists"}`, snapshot(state));
  }
}
