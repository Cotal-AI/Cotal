import { randomBytes } from "node:crypto";
import { contractDigest, mintLifecycleUid, parseRemoteDelegatedRecoveryRequest, parseRemoteDelegatedRecoveryResult, principalKey, rawDigest, rejectionText, type DelegatedRecoveryLocalProof, type DelegatedRecoveryReason, type DelegatedRecoveryRecord, type DelegatedRecoveryScanBinding, type RemoteDelegatedRecoveryLaunchRequest, type RemoteDelegatedRecoveryRequest, type RemoteDelegatedRecoveryResult } from "@cotal-ai/core";
import { agentLifecycleSecretFilePaths, agentSecretKeyForFile, FsSecretStore } from "@cotal-ai/workspace";
import type { ManagerConfig } from "./manager-config.js";
import { withTimeout } from "./manager-timeout.js";
import type { ManagedAgent } from "./seat-types.js";
import type { Runtime } from "./runtime/index.js";

export type DelegatedLaunchPlan = RemoteDelegatedRecoveryLaunchRequest["execute"]["recoveryPlan"];
export type DelegatedRecoveryHold = { target: DelegatedRecoveryRecord["target"]; detail: string };

export function recoveryHoldRefusal(hold: DelegatedRecoveryHold): string {
  return `The Manager could not recover "${hold.target.actor}" (lifecycle ${hold.target.lifecycleUid}): ${hold.detail}. Retry after the Manager recovers this lifecycle.`;
}

/** A trusted embedding routes requests directly to the current assignment's §13.18 host. */
export interface DelegatedRecoveryHost {
  assignmentRevision: number;
  registrationProof: string;
  call(request: RemoteDelegatedRecoveryRequest): Promise<unknown>;
}

type Operation = RemoteDelegatedRecoveryRequest["operation"];
type Body<O extends Operation> = Extract<RemoteDelegatedRecoveryRequest, { operation: O }>["body"];
type Result<O extends Operation> = Extract<RemoteDelegatedRecoveryResult, { ok: true; operation: O }>["result"];
const hash = (value: unknown) => contractDigest(value).slice("sha256:".length);
const bytesHash = (value: string) => rawDigest(value).slice("sha256:".length);

function storeDigests(config: Readonly<ManagerConfig>, prepare = false) {
  const remote = config.remoteAuthority!;
  const store = config.secrets;
  const identity = !prepare && store instanceof FsSecretStore ? store.existingIdentity() : store.identity;
  if (!identity) throw new Error("the delegated agent's original secret store is unavailable");
  return {
    storeBindingDigest: hash([config.space, remote.accountPublicKey, remote.instanceId, remote.lifecycleUid, remote.delegatedRecovery!.assignmentRevision]),
    storeIdentityDigest: hash(identity),
  };
}

export function delegatedLaunchPlan(config: Readonly<ManagerConfig>, runtimeKind: string, launch: Omit<DelegatedLaunchPlan["launch"], "sourceDigest">, source: string): DelegatedLaunchPlan {
  const store = storeDigests(config, true);
  return { runtimeKind, launch: { ...launch, sourceDigest: bytesHash(source) }, localStoreBindingDigest: store.storeBindingDigest, localStoreIdentityDigest: store.storeIdentityDigest };
}

async function localProof(config: Readonly<ManagerConfig>, target: DelegatedRecoveryRecord["target"]): Promise<DelegatedRecoveryLocalProof> {
  const digests = storeDigests(config);
  const files = agentLifecycleSecretFilePaths(config.workspaceRoot, config.space, target.actor, target.lifecycleUid);
  const read = (path: string) => config.secrets.get(agentSecretKeyForFile(path, config.space));
  const [token, sentinel] = await Promise.all([read(files.actorToken), read(files.sentinelCreds)]);
  if (!token || !sentinel) throw new Error("the delegated agent's original actor token or sentinel is missing");
  return { ...digests, actorTokenDigest: bytesHash(token), sentinelDigest: bytesHash(sentinel) };
}

async function call<O extends Operation>(config: Readonly<ManagerConfig>, operation: O, body: Body<O>): Promise<Result<O>> {
  const remote = config.remoteAuthority!, host = remote.delegatedRecovery!;
  const request = parseRemoteDelegatedRecoveryRequest({ v: 1, kind: "manager-delegated-recovery", actor: "cli",
    space: config.space, accountPublicKey: remote.accountPublicKey, instanceId: remote.instanceId, managerLifecycleUid: remote.lifecycleUid,
    currentRegistrationRevision: remote.serveGrant.registrationRevision, serveEpoch: remote.serveGrant.epoch,
    assignmentRevision: host.assignmentRevision, registrationProof: host.registrationProof,
    identities: Object.fromEntries(Object.entries(remote.identities).map(([key, { id }]) => [key, { id }])),
    requestId: randomBytes(16).toString("base64url"), operation, body,
  });
  const sent = Promise.resolve().then(() => host.call(request)).catch(() => {
    throw new Error(`delegated recovery ${operation} host call failed`);
  });
  const raw = await withTimeout(sent, 10_000, `delegated recovery ${operation} host call timed out`);
  let response: RemoteDelegatedRecoveryResult;
  try { response = parseRemoteDelegatedRecoveryResult(raw, request); }
  catch (error) { throw new Error(`invalid delegated recovery ${operation} reply: ${rejectionText(error)}`); }
  if (!response.ok) throw new Error(`delegated recovery ${operation} refused: ${response.error.reasonCode ?? response.error.code}`);
  return response.result as Result<O>;
}

export async function confirmDelegatedLaunch(config: Readonly<ManagerConfig>, intentId: string, expectedIntentRevision: number, target: DelegatedRecoveryRecord["target"], plan: DelegatedLaunchPlan): Promise<void> {
  const proof = await localProof(config, target);
  if (proof.storeBindingDigest !== plan.localStoreBindingDigest || proof.storeIdentityDigest !== plan.localStoreIdentityDigest)
    throw new Error("the delegated agent's secret store changed during enrollment");
  await call(config, "confirm", { intentId, target, expectedIntentRevision, localProof: proof });
}

async function scan(config: Readonly<ManagerConfig>, stopped: () => boolean) {
  let page = await call(config, "scan", {});
  const binding = page.scanBinding;
  const records = new Map<string, DelegatedRecoveryRecord>();
  const cursors = new Set<string>();
  do {
    if (stopped()) return;
    for (const record of page.records) {
      if (records.has(record.intentId)) throw new Error("delegated recovery scan repeats an intent");
      records.set(record.intentId, record);
    }
    if (page.nextCursor === null) break;
    if (cursors.has(page.nextCursor) || page.records.length === 0 || records.size >= binding.memberCount)
      throw new Error("delegated recovery scan did not advance");
    cursors.add(page.nextCursor);
    page = await call(config, "scan", { scanBinding: binding, cursor: page.nextCursor });
  } while (true);
  const members = [...records.values()];
  if (members.length !== binding.memberCount || hash(members.map(r => [r.intentId, r.recoveryRevision, r.descriptorDigest])) !== binding.membersDigest)
    throw new Error("delegated recovery scan membership could not be verified");
  const aliases = members.filter(record => record.phase !== "terminal").map(record => record.target.actor);
  if (new Set(aliases).size !== aliases.length) throw new Error("delegated recovery scan repeats a nonterminal alias");
  return { binding, members };
}

type RecoveryDeps = {
  runtime(kind: string): Promise<Runtime>;
  bind(agent: ManagedAgent): boolean;
  occupant(target: DelegatedRecoveryRecord["target"]): "bound" | "conflict" | "free";
  scanned(records: DelegatedRecoveryRecord[]): boolean;
  hold(target: DelegatedRecoveryRecord["target"], detail: string): void;
  stopped(): boolean;
};

async function bindClaim(config: Readonly<ManagerConfig>, deps: RecoveryDeps, record: DelegatedRecoveryRecord, claimId: string): Promise<ManagedAgent | DelegatedRecoveryReason> {
  const { target, descriptor, localProof: expected, authority, startedAt, executionIdentityDigest } = record;
  if (!descriptor || !expected || !authority || !startedAt || !executionIdentityDigest) return "descriptor-incomplete";
  try {
    if (hash(await withTimeout(localProof(config, target), 10_000, "delegated recovery local proof timed out")) !== hash(expected)) return "store-unavailable";
  } catch {
    return "store-unavailable";
  }
  try {
    if (deps.stopped()) return "scope-changed";
    const runtime = await withTimeout(deps.runtime(descriptor.runtimeKind), 10_000, "delegated recovery runtime load timed out");
    if (deps.stopped()) return "scope-changed";
    if (runtime.kind !== descriptor.runtimeKind || !runtime.rebindDelegated) return "provider-unknown";
    const bound = await withTimeout(runtime.rebindDelegated({ target: { space: config.space, ...target }, runtimeKey: descriptor.runtimeKey, intentId: record.intentId, claimId, expectedExecutionIdentityDigest: executionIdentityDigest }), 10_000, "the runtime did not answer delegated recovery");
    if (bound.state === "held") return bound.reason;
    const { handle } = bound;
    if (bound.executionIdentityDigest !== executionIdentityDigest || handle.name !== target.actor || handle.kind !== descriptor.runtimeKind || handle.reference !== undefined || handle.release !== undefined || handle.status() !== "running") return "identity-unverified";
    const launch = descriptor.launchIdentity;
    return { name: target.actor, id: principalKey(target.owner, target.actor).key, lifecycleUid: target.lifecycleUid, userOwner: target.owner,
      role: launch.role, agent: launch.agent, spawner: launch.spawner, authorityParent: launch.authorityParent, startedAt: Date.parse(startedAt),
      handedOff: true, delegated: true, handle,
      secretPaths: agentLifecycleSecretFilePaths(config.workspaceRoot, config.space, target.actor, target.lifecycleUid),
      launch: { runtime: descriptor.runtimeKind, model: launch.model, variant: launch.variant, events: launch.events,
        allowSubscribe: authority.allowSubscribe, allowPublish: authority.allowPublish, capabilities: authority.scope },
    };
  } catch {
    return "provider-unknown";
  }
}

async function recoverMember(config: Readonly<ManagerConfig>, deps: RecoveryDeps, binding: DelegatedRecoveryScanBinding, record: DelegatedRecoveryRecord): Promise<string | undefined> {
  if (record.phase === "terminal") return;
  if ((record.phase !== "bound" && record.phase !== "eligible") || !record.descriptor)
    return record.phase === "retiring" ? "retiring" : record.reasonCode ?? "descriptor-incomplete";
  const occupant = deps.occupant(record.target);
  if (occupant === "bound" && record.phase === "bound") return;
  if (occupant !== "free") return "scope-changed";
  const { claimId, record: claimed } = await call(config, "claim", { scanBinding: binding, intentId: record.intentId, target: record.target,
    expectedRecoveryRevision: record.recoveryRevision, expectedOrigin: record.descriptor.origin, attemptId: mintLifecycleUid() });
  if (deps.stopped()) return "scope-changed";
  const agent = claimed.descriptorDigest === record.descriptorDigest && claimed.executionIdentityDigest === record.executionIdentityDigest && (claimed.phase === "bound" || claimed.phase === "eligible")
    ? await bindClaim(config, deps, claimed, claimId) : "scope-changed";
  if (deps.stopped()) return "scope-changed";
  try {
    await call(config, "settle", { claimId, expectedRecoveryRevision: claimed.recoveryRevision, settleId: mintLifecycleUid(),
      ...(typeof agent === "string" ? { observation: "held", reasonCode: agent } : { observation: "bound", executionIdentityDigest: claimed.executionIdentityDigest! }),
    });
  } catch (error) {
    if (typeof agent === "string") return `${agent}. The host did not confirm this hold: ${rejectionText(error)}`;
    throw error;
  }
  if (typeof agent === "string") return agent;
  if (!deps.bind(agent)) return "scope-changed";
}

/** No local launch form participates in recovery. The host's durable scan owns admission until finish. */
export async function recoverDelegatedAgents(config: Readonly<ManagerConfig>, deps: RecoveryDeps): Promise<boolean> {
  const snapshot = await scan(config, deps.stopped);
  if (!snapshot || deps.stopped()) return false;
  const { binding, members } = snapshot;
  let held = !deps.scanned(members);
  for (const record of members) {
    if (deps.stopped()) return false;
    const reason = await recoverMember(config, deps, binding, record).catch(rejectionText);
    if (deps.stopped()) return false;
    if (!reason) continue;
    deps.hold(record.target, reason);
    held = true;
  }
  if (held) return false;
  if (deps.stopped()) return false;
  const watched = await call(config, "watch", { afterRevision: binding.sourceRevision });
  if (watched.scanInvalidated || watched.revision < binding.sourceRevision)
    throw new Error("the delegated recovery inventory changed while it was being verified");
  if (deps.stopped()) return false;
  await call(config, "finish", { scanBinding: binding, finishId: mintLifecycleUid(), expectedScopeRevision: binding.sourceRevision });
  return true;
}
