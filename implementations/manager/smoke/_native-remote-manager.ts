import type { RemoteManagerAuthorityMaterial } from "@cotal-ai/core";
import { Manager, managerClusterArtifacts, registerRemoteManagerAuthority, remoteManagerClient as r, type ManagerOptions } from "../dist/index.js";
import { agentExchangeUrl, exchangeAgentToken } from "../../auth/src/agent-exchange.js";
import { remoteManagerRegistrationProof } from "../../auth/src/authority-client.js";
import { hostedManagerGrantReader } from "../src/current-grant.js";

/** Test composition only. Every duty/callback reaches the real auth-service protocol. */
export async function nativeRemoteManager(args: {
  space: string; servers: string; root: string; exchangeUrl: string;
  execution: "runtime" | "none";
  runtime?: string;
  /** Run as the daemon runs a Manager in a service unit of its own (`ManagerOptions.hostedCustody`). */
  hostedCustody?: boolean;
  ManagerClass?: typeof Manager;
  liveManagerAuthority?: ManagerOptions["liveManagerAuthority"];
  skills?: boolean;
  call: (request: any) => Promise<any>;
}) {
  const state = r.loadOrCreateRemoteManagerIdentity(args.root, args.space);
  const prepared: RemoteManagerAuthorityMaterial = await args.call(r.remoteManagerAuthorityRequest(state, "cli", "prepare"));
  const owner = prepared.owner;
  const registered = await registerRemoteManagerAuthority({ space: args.space, server: args.servers, owner, instanceId: state.instanceId, serveActor: prepared.actors.serve,
    prepareCreds: r.materialCredential(prepared, "executor", state.identities.executor), tlsRequired: false,
    evict: async (principals) => {
      const q = r.remoteManagerMaintenanceRequest(state, "cli", "evict-family-principal", state.instanceId, [...principals]);
      return r.remoteManagerMaintenanceResult(await args.call(q), q, owner).evictions!.map((e) => e.verifiedGone);
    } });
  const artifacts = managerClusterArtifacts(), contractArtifacts = [artifacts.document, artifacts.manifest];
  const active: RemoteManagerAuthorityMaterial = await args.call(r.remoteManagerAuthorityRequest(state, "cli", "activate", {
    registrationProof: remoteManagerRegistrationProof(owner, state, contractArtifacts), contractArtifacts,
    ...(prepared.managerCapabilityAuthorizationVersion === 1 ? { managerCapabilityAuthorizationVersion: 1 } : {}),
  }));
  const proof = r.currentRegistrationProof(active), epoch = registered.processEpoch;
  const supervisorCreds = r.materialCredential(prepared, "supervisor", state.identities.supervisor);
  const standing = r.remoteStandingBundleRenewal({ state, owner, registrationProof: proof, supervisorCreds, call: args.call });
  const remote: NonNullable<ManagerOptions["remoteAuthority"]> = {
    ...standing, owner, signInActor: "cli", actors: active.actors, instanceId: state.instanceId, lifecycleUid: state.lifecycleUid, identities: state.identities,
    supervisorCreds, executorCreds: r.materialCredential(prepared, "executor", state.identities.executor), serveCreds: r.materialCredential(active, "serve", state.identities.serve), goalWriterCreds: r.materialCredential(active, "goalWriter", state.identities.goalWriter), sessionLedgerCreds: r.materialCredential(active, "sessionLedger", state.identities.sessionLedger), serveGrant: registered.serveGrant,
    agentBearerExchangeUrl: args.exchangeUrl,
    ...(active.managerCapabilityAuthorizationVersion === 1 ? { readCurrentGrant: hostedManagerGrantReader({
      state, actor: "cli", owner, accountPublicKey: standing.accountPublicKey, registrationProof: proof, request: args.call,
    }) } : {}),
    renewExecutor: async () => r.materialCredential(await args.call(r.remoteManagerAuthorityRequest(state, "cli", "renew", { registrationProof: proof })), "executor", state.identities.executor),
    mintSessionServing: async (a) => r.materialCredential(await args.call(r.remoteManagerAuthorityRequest(state, "cli", "session", { registrationProof: remoteManagerRegistrationProof(owner, state), session: { id: a.identity.id, endpoint: a.endpoint, sessionId: a.sessionId, epoch: a.epoch, exp: a.exp } })), "sessionServing", a.identity),
    mintRetirementRequester: async (a) => r.materialCredential(await args.call(r.remoteManagerAuthorityRequest(state, "cli", "retire", { registrationProof: remoteManagerRegistrationProof(owner, state), retirement: { id: a.identity.id, target: a.target, opId: a.opId, serveEpoch: a.serveEpoch } })), "retirementRequester", a.identity),
    prepareAgentRetirement: async (a) => { const q = r.remoteManagedAgentPrepareRetirementRequest(state, "cli", proof, epoch, a.target, a.opId); r.remoteManagedAgentRetirementPrepared(await args.call(q), q); },
    validateRetainedAgent: async ({ owner: targetOwner, actor, lifecycleUid, actorToken, sentinelCreds, includeRootExpiresAt }) => {
      const q = r.remoteRetainedAgentValidationRequest(state, "cli", proof, epoch, { owner: targetOwner, actor, lifecycleUid }, actorToken, sentinelCreds, includeRootExpiresAt);
      return r.retainedAgentAuthority(await args.call(q), q);
    },
    enrollManagedAgent: async ({ target, spawn, requestId }) => {
      const q = r.remoteManagedAgentEnrollmentRequest(state, "cli", proof, epoch, target, spawn, requestId);
      return r.remoteManagedAgentEnrollmentMaterial(await args.call(q), q);
    },
    exchangeAgentToken: ({ exchangeUrl, ...body }) => exchangeAgentToken({ exchangeUrl: agentExchangeUrl(exchangeUrl, "the exchange URL"), space: args.space, body }),
    authorizeParticipation: async (caller) => { const q = r.remoteManagerParticipationAuthorizationRequest(state, "cli", proof, epoch, caller); return r.remoteManagerParticipationAuthorized(await args.call(q), q, owner); },
    authorizeAdmin: async (caller) => { const q = r.remoteManagerAdminAuthorizationRequest(state, "cli", proof, epoch, caller); return r.remoteManagerAdminAuthorized(await args.call(q), q, owner); },
    ...(args.skills ? { ...r.remotePresenceKeeperAuthority({ state, owner, call: args.call, maintain: args.call }),
      authorizeSkills: async (subject: string) => {
        const q = r.remoteManagerSkillsAuthorizationRequest(state, proof, epoch, subject);
        return r.remoteManagerSkillsAuthorized(await args.call(q), q, owner);
      } } : {}),
    scanGoalIndex: async () => { const q = r.remoteManagerGoalIndexScanRequest(state, "cli", proof, epoch); return r.remoteManagerGoalIndexEntries(await args.call(q), q, owner); },
    ...(args.execution === "runtime" ? { runHosting: r.remoteRunHosting({ state, owner, registrationProof: proof, accountPublicKey: standing.accountPublicKey, processEpoch: epoch, requestRunAdmission: args.call, requestRunSubmission: args.call, requestRunAttempt: args.call, requestRunRevoke: args.call, requestRunCancel: args.call, call: args.call }) } : {}),
  };
  const ManagerClass = args.ManagerClass ?? Manager;
  const manager = new ManagerClass({ space: args.space, servers: args.servers, workspaceRoot: args.root, execution: args.execution,
    ...(args.execution === "none" ? { pooled: true } : { runtime: args.runtime ?? "pty" }), ...(args.hostedCustody ? { hostedCustody: true } : {}),
    remoteAuthority: remote, ...(args.liveManagerAuthority ? { liveManagerAuthority: args.liveManagerAuthority } : {}) });
  await manager.start();
  return { manager, state, owner, epoch, remote };
}
