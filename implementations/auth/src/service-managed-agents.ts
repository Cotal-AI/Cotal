/** The authority plane's managed-agent family: retained-agent validation, managed-agent enrollment and
 *  its verification, prepare-retirement, and the managed runtime check. */
import { CotalEndpoint, patternInAllow, provisionAgentDurables, EpEnvelopeError, mintCreds, newIdentity, type readRunAdmission, mintLifecycleUid, type SpaceAuth, sameManagedGrantCustody, withIssuerSession, sessionTransferOf } from "@cotal-ai/core";
import { authorizeRemoteRetainedAgentValidation } from "./retained-manager-validation.js";
import { assertRunDriver, authorizeRemoteManagedAgentEnrollment, resolveRemoteSpawner, servedStart, authorizeRemoteManagedAgentPrepareRetirement, authorizeRemoteManagedAgentRuntimeCreate, authorizeRemoteManagedAgentRuntimeStatus } from "./managed-agent-enrollment.js";
import { resolveReadAcl } from "@cotal-ai/core";
import { sessionTransferReceiver } from "./session-transfer-names.js";
import { SpawnerGrantRefusal, assertRunStarterMayStart, assertWithinRunDelegation, assertWithinSpawnerGrant, findActorUnified, findManagedActor, rollbackManagedActorIf, withManagedGrantTransaction, type ActorRow } from "./ledger.js";
import type { managerGateReads } from "./callout-authority.js";
import type { AuthorityClientOpts } from "./authority-client.js";
import type { managedRetirementAuthority } from "./service-managed-retirement.js";
import type { AuthAuthorityPlane } from "./service-plane-types.js";
import type { OpenAuthAuthorityPlaneOptions } from "./service.js";
import { assertManagedParentContinuity, assertParentAdmissionCeiling, captureManagedParent, verifyIssuedSpawnDelegation } from "./managed-parent-edge.js";
import type { IssuerSession, IssuedSourceRef, RemoteManagedAgentEnrollmentRequest } from "@cotal-ai/core";
import { matchesHostedStart, readAttestedRunAdmission, recordedParentProof, type HostedParentDeps, type HostedResult, type UidPolicy } from "./managed-hosted-admission.js";
import { recordIssuedParentAdmission, runParentAdmissionKey } from "./managed-parent-admission.js";
import { AttestedWriteRefusal, nothingWritten, writeAttestedManagedChild, type AttestedWriteDeps } from "./managed-attested-write.js";
import { readAttemptReceipt } from "./managed-attempt-receipt.js";
import { chatSessionAliasPresent } from "./chat-session-row.js";
import { authorizeChildHandoff, childHandoffWasConsumed, consumeChildHandoff, readChildHandoff } from "./managed-child-handoff.js";
import type { KV } from "@nats-io/kv";

/** What managedAgentAuthority reads from the authority-plane closure. Each is a closure constant
 *  or parameter bound once before the plane's operations are built, never reassigned. */
export interface ManagedAgentDeps {
  server: OpenAuthAuthorityPlaneOptions["server"];
  space: OpenAuthAuthorityPlaneOptions["space"];
  dataAccount: OpenAuthAuthorityPlaneOptions["dataAccount"];
  observeLegacyManagerGate: ReturnType<typeof managerGateReads>["observeLegacyManagerGate"];
  refuseIfFenced: () => void;
  issuerAuth: () => SpaceAuth;
  composedSourceIsLive: (session: IssuerSession) => (source: IssuedSourceRef) => Promise<boolean>;
  parentHandoffKv?: KV;
  claimUid: AttestedWriteDeps["claimUid"];
  takeObservedSpawnRequest: (subject: string, enrollment: { actor: string; tokenHash: string }) => Promise<boolean>;
  liveAdmission?: import("./live-manager-admission.js").LiveManagerAdmission;
  readRunStarterAdmission: (runId: string) => Promise<Awaited<ReturnType<typeof readRunAdmission>>["admission"]>;
  deprovisionManagedFootprint: (owner: string, actor: string, lifecycleUid: string, memberChannels: string[]) => Promise<void>;
  managedRetirement: ReturnType<typeof managedRetirementAuthority>;
  serializedForAlias: <T>(dir: string, owner: string, actor: string, fn: () => Promise<T>) => Promise<T>;
  opts: OpenAuthAuthorityPlaneOptions;
  onConnection: AuthorityClientOpts["onConnection"] | undefined;
  resolvePluginChannelState: AuthAuthorityPlane["resolvePluginChannelState"];
}

/** The plane's managed-agent operations (retained validation, enrollment and its verification,
 *  prepare-retirement verification and the runtime check), over the closure's deps. */
export function managedAgentAuthority(deps: ManagedAgentDeps): Pick<AuthAuthorityPlane, "validateRetainedAgent" | "verifyManagedAgentEnrollment" | "commitManagedAgentEnrollment" | "verifyManagedAgentPrepareRetirement" | "enrollManagedAgent" | "prepareManagedAgentRetirement" | "verifyManagedAgentRuntime"> {
  const { space, dataAccount, observeLegacyManagerGate, refuseIfFenced, takeObservedSpawnRequest, readRunStarterAdmission, managedRetirement, opts, resolvePluginChannelState } = deps;
  return {
    validateRetainedAgent: async (holder) => {
      refuseIfFenced();
      return authorizeRemoteRetainedAgentValidation({
        ...holder,
        proofSecret: dataAccount.signingSeed,
        space,
        observeManagerGate: observeLegacyManagerGate,
      });
    },
    verifyManagedAgentEnrollment: async ({ owner, scope, request }) => {
      refuseIfFenced();
      const r = await authorizeRemoteManagedAgentEnrollment({
        owner,
        scope,
        proofSecret: dataAccount.signingSeed,
        space,
        request,
        observeManagerGate: observeLegacyManagerGate,
      });
      // The host platform writes the grant, so this door decides its parent and bounds it as the
      // enrollment below does: by the caller it observed asking, or the run's starter, through the
      // ledger walk, and for a run also by the grant its admission froze (SPEC 13.6). The read is
      // the set the enrollment provisions; any other list the target omits is measured as empty.
      const t = r.target;
      const spawner = await resolveRemoteSpawner({ request: r, owner, takeObserved: takeObservedSpawnRequest,
        readAdmission: runId => readAttestedRunAdmission(readRunStarterAdmission, runId), liveAdmission: deps.liveAdmission });
      const { enabled } = await resolvePluginChannelState(space);
      const helper = { owner, actor: t.actor, scope: t.capabilities ?? [], allowSubscribe: resolveReadAcl(t.subscribe ?? [], t.allowSubscribe, enabled), allowPublish: t.allowPublish ?? [], role: t.role };
      if (spawner.run !== undefined) {
        // A retry of an enrollment whose row stands starts no further helper, here as in the enrollment below.
        if (findManagedActor(opts.dir, owner, t.actor)?.tokenHash !== t.tokenHash) assertRunStarterMayStart(opts.dir, spawner.run);
        assertWithinRunDelegation(spawner.run.runId, spawner.run.starter, spawner.run.delegation, helper, enabled);
      }
      assertWithinSpawnerGrant(opts.dir, { ...helper, parent: spawner.parent }, "spawn", enabled);
      if (spawner.live && spawner.proof?.occurrence.kind === "issued-spawn")
        recordIssuedParentAdmission(opts.dir, space, "spawn", spawner.proof.occurrence.subject, spawner.proof.caller);
      const attested = attestedSpawn(deps, r, spawner, helper, enabled);
      if (spawner.live && !attested) {
        const holder = nameHolder(deps, r, helper);
        if (holder !== undefined)
          throw new EpEnvelopeError("conflict", `The name "${t.actor}" is already taken by ${holder}. Start the helper under another name.`, undefined, "not-executed");
        throw new EpEnvelopeError("permission-denied", "The dedicated spawn requires the issuer's attested commit path.");
      }
      const receiver = sessionTransferReceiver(opts.dir, owner, t.actor, spawner.parent);
      return { request: r, parent: spawner.parent, attested, ...(receiver && { receiver }) };
    },
    commitManagedAgentEnrollment: args => commitManagedAgentEnrollment(deps, args),
    verifyManagedAgentPrepareRetirement: async ({ owner, scope, request }) => {
      refuseIfFenced();
      return authorizeRemoteManagedAgentPrepareRetirement({
        owner,
        scope,
        proofSecret: dataAccount.signingSeed,
        space,
        request,
        observeManagerGate: observeLegacyManagerGate,
      });
    },
    enrollManagedAgent: args => enrollManagedAgent(deps, args),
    prepareManagedAgentRetirement: managedRetirement.prepareManagedAgentRetirement,
    verifyManagedAgentRuntime: async ({ owner, request }) => {
      refuseIfFenced();
      const args = { owner, dir: opts.dir, proofSecret: dataAccount.signingSeed, space, request, observeManagerGate: observeLegacyManagerGate };
      return request.kind === "manager-managed-agent-runtime-status"
        ? authorizeRemoteManagedAgentRuntimeStatus({ ...args, request })
        : authorizeRemoteManagedAgentRuntimeCreate({ ...args, request });
    },
  };
}

/** Who already has the name that this start asks for. The row that an earlier try of the same start wrote is not another holder. */
function nameHolder(deps: ManagedAgentDeps, r: Awaited<ReturnType<typeof authorizeRemoteManagedAgentEnrollment>>, helper: { owner: string; actor: string }): string | undefined {
  const { space, opts: { dir } } = deps, held = findActorUnified(dir, helper.owner, helper.actor);
  if (chatSessionAliasPresent(dir, helper.owner, helper.actor)) return "a chat session";
  if (held === undefined) return undefined;
  const receipt = r.spawn && readAttemptReceipt(dir, space, r.spawn.served);
  if (receipt !== undefined && receipt.lifecycleUid === held.lifecycleUid) return undefined;
  return held.kind === "interactive" ? "a signed-in person" : "another agent";
}

/** Check whether a served start has a recorded parent proof that would authorize an attested write. */
function attestedSpawn(deps: ManagedAgentDeps, r: Awaited<ReturnType<typeof authorizeRemoteManagedAgentEnrollment>>, spawner: Awaited<ReturnType<typeof resolveRemoteSpawner>>,
  helper: Omit<Parameters<typeof assertWithinSpawnerGrant>[1], "parent">, enabled: boolean): boolean {
  if (r.spawn === undefined || deps.parentHandoffKv === undefined) return false;
  const { space, opts: { dir } } = deps;
  const recorded = recordedParentProof(dir, space, spawner);
  if (!recorded || !matchesHostedStart(r.spawn, recorded.proof.occurrence)) return false;
  const read = (owner: string, actor: string) => findActorUnified(dir, owner, actor);
  try {
    if (nameHolder(deps, r, helper) !== undefined) return false;
    assertParentAdmissionCeiling(recorded.proof.caller, recorded.ceiling, helper, enabled, assertWithinRunDelegation);
    return captureManagedParent(read, space, { ...helper, parent: spawner.parent, lifecycleUid: mintLifecycleUid() }, recorded.proof, enabled, assertWithinRunDelegation, dir) !== undefined;
  } catch (e) { if (e instanceof EpEnvelopeError || e instanceof SpawnerGrantRefusal) return false; throw e; }
}

/** The plane's commit: the attested write over the plane's own deps. Never provisions, never issues. */
async function commitManagedAgentEnrollment(deps: ManagedAgentDeps, args: Parameters<AuthAuthorityPlane["commitManagedAgentEnrollment"]>[0]): ReturnType<AuthAuthorityPlane["commitManagedAgentEnrollment"]> {
  if (deps.parentHandoffKv === undefined) throw new AttestedWriteRefusal("unavailable", "attested enrollment needs the child handoff store, which this plane does not hold", nothingWritten());
  return writeAttestedManagedChild({
    space: deps.space, dir: deps.opts.dir, proofSecret: deps.dataAccount.signingSeed, observeManagerGate: deps.observeLegacyManagerGate,
    takeObservedSpawnRequest: deps.takeObservedSpawnRequest, liveAdmission: deps.liveAdmission, readRunStarterAdmission: deps.readRunStarterAdmission, parentHandoffKv: deps.parentHandoffKv,
    admitAndConsume: admitAndConsumeHostedParent,
    server: deps.server, issuerAuth: deps.issuerAuth, composedSourceIsLive: deps.composedSourceIsLive, resolvePluginChannelState: deps.resolvePluginChannelState,
    claimUid: deps.claimUid, serializedForAlias: deps.serializedForAlias, refuseIfFenced: deps.refuseIfFenced,
    ...(deps.opts.eventPayloadsWithheld !== undefined ? { eventPayloadsWithheld: deps.opts.eventPayloadsWithheld } : {}),
  }, args);
}

async function enrollManagedAgent(deps: ManagedAgentDeps,
  { owner, scope, request, sentinelCreds, agentBearerExchangeUrl }: Parameters<AuthAuthorityPlane["enrollManagedAgent"]>[0],
): ReturnType<AuthAuthorityPlane["enrollManagedAgent"]> {
  const { space, dataAccount, observeLegacyManagerGate, refuseIfFenced, takeObservedSpawnRequest,
    readRunStarterAdmission, deprovisionManagedFootprint, serializedForAlias, opts, resolvePluginChannelState } = deps;
  refuseIfFenced();
  const r = await authorizeRemoteManagedAgentEnrollment({ owner, scope, proofSecret: dataAccount.signingSeed, space, request, observeManagerGate: observeLegacyManagerGate });
  const t = r.target;
  const subscribe = t.subscribe ?? [];
  // An omitted or empty read list reads the subscribe set, so the bound, the row and the
  // footprint all take the read set it resolves to.
  const { lifecycleUid, row, allowSubscribe, receiver } = await serializedForAlias(opts.dir, owner, t.actor, async () => {
        // The custody this enrollment attests: the instance the authorized request names, checked
        // against its current registration above. Never a field of the participant's target.
        const custody = { kind: "remote-manager" as const, instanceId: r.instanceId };
        // The helper's parent is the caller this host observed asking for it, not the manager, so
        // the ledger bounds the helper by that caller's grant (SPEC 13.6). A retry of an enrollment
        // whose row stands answers from that row, whose parent was decided when it was written, so
        // it consumes no observation.
        const existing = findManagedActor(opts.dir, owner, t.actor);
        const handoffKv = deps.parentHandoffKv;
        if (existing?.tokenHash !== t.tokenHash && handoffKv && r.spawn &&
            await childHandoffWasConsumed(handoffKv, space, r.spawn.served)) {
          throw new EpEnvelopeError("conflict", "The admitted child handoff has already been consumed.");
        }
        const spawner = existing?.tokenHash === t.tokenHash ? undefined : await resolveRemoteSpawner({
           request: r, owner, takeObserved: takeObservedSpawnRequest, readAdmission: readRunStarterAdmission, liveAdmission: deps.liveAdmission,
        });
        const { enabled } = await resolvePluginChannelState(space);
        const allowSubscribe = resolveReadAcl(subscribe, t.allowSubscribe, enabled);
        const grant = { owner, actor: t.actor, scope: t.capabilities ?? [], allowSubscribe,
          allowPublish: t.allowPublish ?? [], ...(t.role !== undefined ? { role: t.role } : {}) };
        if (spawner) {
          if (spawner.run) {
            assertRunStarterMayStart(opts.dir, spawner.run);
            assertWithinRunDelegation(spawner.run.runId, spawner.run.starter, spawner.run.delegation, grant, enabled);
          }
          assertWithinSpawnerGrant(opts.dir, { ...grant, parent: spawner.parent }, "spawn", enabled);
        }
        const receiver = sessionTransferReceiver(opts.dir, owner, t.actor, spawner?.parent ?? existing?.parent ?? "");
        const transfer = sessionTransferOf(t.actor);
        const handoffChild = { grant, instanceId: r.instanceId, managerLifecycleUid: r.managerLifecycleUid,
          enrollmentDigest: t.tokenHash, runId: r.spawn?.runId ?? null };
        const heldRetry = existing?.tokenHash === t.tokenHash ? existing : undefined;
        if (heldRetry && !(new Set(heldRetry.allowSubscribe).size === new Set(allowSubscribe).size &&
            heldRetry.allowSubscribe.every(channel => allowSubscribe.includes(channel)))) {
          throw new EpEnvelopeError("conflict", `managed agent "${t.actor}" is enrolled at lifecycle ${heldRetry.lifecycleUid} to read [${heldRetry.allowSubscribe.join(", ")}], and this retry reads [${allowSubscribe.join(", ")}]; prepare that lifecycle's retirement and enroll it again`);
        }
        if (heldRetry) await assertRetriedStart(deps, heldRetry, r, owner, handoffChild);
         const proof = await authorizeHostedParent(deps, r.spawn?.served, handoffChild, spawner, grant, enabled);
         if (spawner?.live) {
           if (!proof) throw new EpEnvelopeError("permission-denied", "The dedicated spawn has no verified base parent evidence.");
           await spawner.live.recheck();
         }
        // ONE synchronous transaction for the read, the decision and the write, so an
        // enrollment in another process (or a provider grant) cannot land between them.
        const decided = withManagedGrantTransaction(opts.dir, (tx) => {
          const current = tx.read(owner, t.actor);
          const held = current?.kind === "managed-agent" ? current : undefined;
          // The token digest names one enrollment. A held row with this request's digest is that
          // enrollment retried, so it answers the same uid; any other held row is a lifecycle that
          // still runs, and taking its grant would strand it.
          if (held !== undefined && held.tokenHash !== t.tokenHash)
            throw new EpEnvelopeError("conflict", `managed agent "${t.actor}" is enrolled at lifecycle ${held.lifecycleUid}; prepare that lifecycle's retirement before enrolling a successor`);
          // A retry is this enrollment only if the held row records this exact custody. A row with
          // none, or with another, is never upgraded or adopted here.
          if (held !== undefined && (held.custody === undefined || !sameManagedGrantCustody(held.custody, custody)))
            throw new EpEnvelopeError("conflict", `managed agent "${t.actor}" is held at lifecycle ${held.lifecycleUid} under another custody; it was not adopted by this enrollment`);
          // A retry provisions the read this request resolves to, so it is this enrollment only if
          // that read is the one its grant records. A grant an older host wrote for a target that
          // named only a subscribe set records no read.
          if (held !== undefined && !(new Set(held.allowSubscribe).size === new Set(allowSubscribe).size && held.allowSubscribe.every((ch) => allowSubscribe.includes(ch))))
            throw new EpEnvelopeError("conflict", `managed agent "${t.actor}" is enrolled at lifecycle ${held.lifecycleUid} to read [${held.allowSubscribe.join(", ")}], and this retry reads [${allowSubscribe.join(", ")}]; prepare that lifecycle's retirement and enroll it again`);
          // A retry walks the held grant again: its spawner chain may have narrowed since the
          // first answer, and provisioning would restore what it took away.
          if (held !== undefined) {
            if (held.originalDelegation && !proof && held.lifecycleUid !== existing?.lifecycleUid)
              throw new EpEnvelopeError("conflict", "The attested enrollment changed during the retry.");
            assertWithinSpawnerGrant(opts.dir, held, "spawn", enabled);
            if (held.originalDelegation) assertManagedParentContinuity(tx.read, space, held.originalDelegation, enabled, assertWithinRunDelegation, opts.dir);
            return { lifecycleUid: held.lifecycleUid!, row: held, wrote: false };
          }
          if (spawner === undefined)
            throw new EpEnvelopeError("conflict", `managed agent "${t.actor}" was enrolled for this token and is gone; enroll it again`);
          // A run's helper is also bounded by what the run's starter held at admission, beside the
          // walk over the starter's current row below.
          if (spawner.run !== undefined) {
            assertRunStarterMayStart(opts.dir, spawner.run);
            assertWithinRunDelegation(spawner.run.runId, spawner.run.starter, spawner.run.delegation, {
              owner, actor: t.actor, scope: t.capabilities ?? [], allowSubscribe, allowPublish: t.allowPublish ?? [], role: t.role,
            }, enabled);
          }
          // A fresh uid is never one a retirement tombstoned, and only the host can make that
          // promise. The grant's envelope walk refuses an over-wide request before any durable exists.
          const lifecycleUid = mintLifecycleUid();
          const child = {
            ...grant,
            ...(t.eventPayloads === false || opts.eventPayloadsWithheld === true ? { eventPayloads: false as const } : {}),
            ...(t.label !== undefined ? { label: t.label } : {}),
            parent: spawner.parent,
            lifecycleUid,
            tokenHash: t.tokenHash,
            custody,
            ...(transfer !== undefined ? { sessionTransfer: transfer } : {}),
          };
           const edge = proof && captureManagedParent(tx.read, space, child, proof, enabled, assertWithinRunDelegation, opts.dir);
           if (spawner.live && !edge) throw new EpEnvelopeError("permission-denied", "The dedicated spawn could not bind the helper to its verified parent chain.", undefined, "not-executed");
           const row = tx.grantManaged(child, enabled, edge);
          return { lifecycleUid, row, wrote: true };
        });
        const { lifecycleUid, row } = decided;
        let recorded: string[];
        try {
          recorded = await provisionManagedAgent(deps, { owner, actor: t.actor, lifecycleUid },
            { subscribe, allowSubscribe, role: row.role, pluginChannelsEnabled: enabled, currentReads: committedReads(opts.dir, owner, t.actor, lifecycleUid) });
        } catch (e) {
          // A retried enrollment's first answer may already have reached the participant, so its
          // grant stays. A grant this call wrote gave the participant no uid, so it can never be
          // retired: it and any durable it got must go now. The revoke removes only the row this
          // call wrote: same uid AND same custody, read under the grant lock.
          if (decided.wrote) {
            rollbackManagedActorIf(opts.dir, owner, t.actor, { lifecycleUid, custody });
            await deprovisionManagedFootprint(owner, t.actor, lifecycleUid, []).catch((err) =>
              opts.log(`auth-service: refused enrollment of ${owner}/${t.actor} left durables at ${lifecycleUid}: ${err instanceof Error ? err.message : String(err)}`));
          }
          throw e;
        }
        // The answer keeps the request's own spelling unless an edit took something from it.
        return { lifecycleUid, row, receiver, allowSubscribe: allowSubscribe.every((channel) => patternInAllow(recorded, channel, enabled)) ? allowSubscribe : recorded };
  });
  return {
    v: 1,
    kind: "manager-managed-agent-enrollment",
    space,
    owner,
    actor: r.actor,
    instanceId: r.instanceId,
    managerLifecycleUid: r.managerLifecycleUid,
    requestId: r.requestId,
    registrationProof: r.registrationProof,
    serveEpoch: r.serveEpoch,
    material: {
      owner,
      actor: t.actor,
      lifecycleUid,
      sentinelCreds,
      subscribe,
      allowSubscribe,
      allowPublish: row.allowPublish,
      agentBearerExchangeUrl,
      ...(receiver && { receiver }),
    },
  };
}

/** Admit the observed spawn as a parent proof: the one-time handoff is prepared, admitted and released, never consumed here. */
async function admitHostedParent(deps: HostedParentDeps, kv: NonNullable<HostedParentDeps["parentHandoffKv"]>, served: string, handoffChild: unknown,
  spawner: Awaited<ReturnType<typeof resolveRemoteSpawner>> | undefined, grant: Parameters<typeof assertParentAdmissionCeiling>[2], enabled: boolean) {
  const { opts: { dir }, space, server, issuerAuth } = deps;
  if (spawner?.live && spawner.proof?.occurrence.kind === "issued-spawn")
    recordIssuedParentAdmission(dir, space, "spawn", served, spawner.proof.caller);
  const recorded = recordedParentProof(dir, space, spawner);
  if (!recorded) return undefined;
  const { proof, ceiling } = recorded;
  assertParentAdmissionCeiling(proof.caller, ceiling, grant, enabled, assertWithinRunDelegation);
  const admitted = await authorizeChildHandoff(kv, space, served, handoffChild, async () => {
    if (proof.occurrence.kind === "issued-spawn") {
      const subject = proof.occurrence.subject;
      await withIssuerSession({ servers: server, space, auth: issuerAuth(), tls: false }, session =>
        verifyIssuedSpawnDelegation(session.store, deps.composedSourceIsLive(session), space, proof.caller, subject));
      await spawner?.live?.recheck();
      return true;
    }
    if (!spawner?.run) return false;
    const current = await deps.readRunStarterAdmission(proof.occurrence.runId);
    return current !== undefined && runParentAdmissionKey(current) === proof.occurrence.admissionDigest;
  });
  return admitted ? proof : undefined;
}

const UID_POLICY_MEMBERS = ["claim", "holderCheck", "probe"];

function assertClosedPolicy(policy: unknown): asserts policy is UidPolicy {
  const members = policy as Record<string, unknown> | null;
  if (members === null || typeof members !== "object" || Object.keys(members).sort().join(",") !== UID_POLICY_MEMBERS.join(",") ||
      !UID_POLICY_MEMBERS.every(name => typeof members[name] === "function"))
    throw new EpEnvelopeError("bad-request", "the uid policy is closed: it takes exactly probe, holderCheck and claim, each a function");
}

/**
 * The one place a child handoff is admitted and consumed. The order is fixed here, whatever order a caller wrote its policy in: admit, probe, holderCheck, claim, consume.
 * A claim that won is never released: a uid reservation is create-only, so every answer after it carries `claim: "held"`.
 */
export async function admitAndConsumeHostedParent(deps: HostedParentDeps, served: string | undefined, handoffChild: unknown,
  spawner: Awaited<ReturnType<typeof resolveRemoteSpawner>> | undefined, grant: Parameters<typeof assertParentAdmissionCeiling>[2], enabled: boolean,
  policy?: UidPolicy): Promise<HostedResult> {
  if (policy !== undefined) assertClosedPolicy(policy);
  const kv = deps.parentHandoffKv;
  if (!kv || !served) return { outcome: "not-admitted" };
  const proof = await admitHostedParent(deps, kv, served, handoffChild, spawner, grant, enabled);
  if (!proof) return { outcome: "not-admitted" };
  let claim: "held" | "none" = "none";
  if (policy !== undefined) {
    if (!policy.probe(proof)) return { outcome: "uid-refused", at: "probe" };
    if (!policy.holderCheck()) return { outcome: "uid-refused", at: "holderCheck" };
    if (await policy.claim() !== "won") return { outcome: "uid-refused", at: "claim" };
    claim = "held";
  }
  try {
    await spawner?.live?.claim();
    if (await consumeChildHandoff(kv, deps.space, served)) return { outcome: "spent", proof };
    return { outcome: await childHandoffWasConsumed(kv, deps.space, served) ? "already-consumed" : "consume-failed", claim };
  } catch (error) {
    return { outcome: "consume-unknown", claim, error };
  }
}

/** Whether the start that a retry names may be answered with the grant the agent holds (SPEC 13.1).
 *
 *  The start the grant came from answers with its own handoff. A start of its own has none: the first answer was lost,
 *  the agent was started again, and the token digest names the enrollment. Any other handoff under the start refuses it,
 *  and so does a start of another kind than the grant's, or of a run whose admission was revoked. A start that a first
 *  enrollment could not name is refused before it is taken. A start on the dedicated ingress is admitted by live rights,
 *  which a retry does not read, so there only the start the grant came from answers. */
async function assertRetriedStart(deps: ManagedAgentDeps, held: Pick<ActorRow, "originalDelegation">,
  request: RemoteManagedAgentEnrollmentRequest, owner: string, child: unknown): Promise<void> {
  const { spawn, target } = request, { space, parentHandoffKv: kv } = deps, origin = held.originalDelegation?.occurrence;
  const refusal = new EpEnvelopeError("conflict", "The enrollment does not match the admitted child handoff.");
  if (origin && !(spawn && kv)) throw refusal;
  if (!spawn) return;
  const { caller, dedicated } = servedStart(request, spawn.served, owner);
  if (spawn.runId !== undefined) assertRunDriver(spawn.runId, owner, caller);
  // Take the start for this enrollment. At most one grant comes from it. The answer does not depend on the take.
  if (!dedicated) await deps.takeObservedSpawnRequest(spawn.served, target);
  if (!kv) return;
  const handoff = await readChildHandoff(kv, space, spawn.served, child).catch((e: unknown) => {
    throw new EpEnvelopeError("unavailable", `the record of this start could not be read, so nothing was changed; try again (${e instanceof Error ? e.message : String(e)})`);
  });
  if (handoff.exact || (!origin && !handoff.consumed)) return;
  if (!handoff.none || !origin || dedicated) throw refusal;
  if (origin.kind === "issued-spawn") {
    if (spawn.runId !== undefined || spawn.served === origin.subject) throw refusal;
    return;
  }
  if (spawn.runId !== origin.runId) throw refusal;
  const run = await readAttestedRunAdmission(deps.readRunStarterAdmission, origin.runId);
  if (!run || runParentAdmissionKey(run) !== origin.admissionDigest) throw refusal;
}

async function authorizeHostedParent(deps: ManagedAgentDeps, served: string | undefined, handoffChild: unknown,
  spawner: Awaited<ReturnType<typeof resolveRemoteSpawner>> | undefined,
  grant: Parameters<typeof assertParentAdmissionCeiling>[2], enabled: boolean) {
  const admitted = await admitAndConsumeHostedParent(deps, served, handoffChild, spawner, grant, enabled);
  switch (admitted.outcome) {
    case "spent": return admitted.proof;
    case "not-admitted": return undefined;
    case "consume-unknown": throw admitted.error;
    case "uid-refused": throw new EpEnvelopeError("internal", "a uid refusal without a uid policy");
    default: throw new EpEnvelopeError("conflict", "The admitted child handoff has already been consumed.");
  }
}

/** The read list of one lifecycle's committed grant, read again on every call. An edit after the enrollment decided
 *  reaches the read record this way, and a grant that is gone or of another lifecycle stops the provisioning. */
const committedReads = (dir: string, owner: string, actor: string, lifecycleUid: string) => async (): Promise<readonly string[]> => {
  const row = findManagedActor(dir, owner, actor);
  if (row?.lifecycleUid !== lifecycleUid)
    throw new EpEnvelopeError("conflict", `managed agent "${actor}" lost its grant at lifecycle ${lifecycleUid} while it was provisioned`);
  return row.allowSubscribe;
};

async function provisionManagedAgent({ space, server, onConnection, issuerAuth }: ManagedAgentDeps,
  agent: Parameters<typeof provisionAgentDurables>[1], grant: Parameters<typeof provisionAgentDurables>[2]): Promise<string[]> {
  const identity = newIdentity();
  const provisioner = new CotalEndpoint({
    space,
    servers: server,
    onConnection: nc => onConnection?.(nc, `cotal:provisioner:${space}`),
    channels: [],
    creds: await mintCreds(issuerAuth(), identity, "provisioner"),
    card: { id: identity.id, name: "provisioner", role: "provisioner", kind: "endpoint" },
    registerPresence: false,
    watchPresence: false,
    watchChannels: false,
    consume: false,
  });
  await provisioner.start();
  try {
    return await provisionAgentDurables(provisioner, agent, grant);
  } finally {
    await provisioner.stop();
  }
}
