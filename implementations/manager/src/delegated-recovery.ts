import { randomBytes } from "node:crypto";
import { contractDigest, mintLifecycleUid, parseRemoteDelegatedRecoveryRequest, parseRemoteDelegatedRecoveryResult, principalKey, rawDigest, rejectionText, type DelegatedRecoveryLocalProof, type DelegatedRecoveryReason, type DelegatedRecoveryRecord, type DelegatedRecoveryScanBinding, type RemoteDelegatedRecoveryLaunchRequest, type RemoteDelegatedRecoveryRequest, type RemoteDelegatedRecoveryResult } from "@cotal-ai/core";
import { agentLifecycleSecretFilePaths, agentSecretKeyForFile, FsSecretStore } from "@cotal-ai/workspace";
import type { ManagerConfig } from "./manager-config.js";
import { withTimeout } from "./manager-timeout.js";
import type { ManagedAgent } from "./seat-types.js";
import { RuntimeProviderUnavailable, type Runtime } from "./runtime/index.js";

export type DelegatedLaunchPlan = RemoteDelegatedRecoveryLaunchRequest["execute"]["recoveryPlan"];
type RecoveryFailure = { reasonCode?: DelegatedRecoveryReason; detail: string };
type CodedFailure = RecoveryFailure & { reasonCode: DelegatedRecoveryReason };
export type DelegatedRecoveryHold = { target: DelegatedRecoveryRecord["target"] } & (RecoveryFailure | { pending: true; detail: "verification is pending" });

export function recoveryHoldRefusal(hold: DelegatedRecoveryHold): string {
  const child = `"${hold.target.actor}" (lifecycle ${hold.target.lifecycleUid})`;
  if ("pending" in hold) return `The Manager is verifying ${child} for recovery. Wait for verification to finish.`;
  return `The Manager could not recover ${child}: ${hold.detail}. ${recoveryNextStep(hold.reasonCode)}`;
}

function recoveryNextStep(reason?: DelegatedRecoveryReason): string {
  if (reason === "identity-changed") return "The lifecycle owner must submit a retirement intent.";
  if (reason === "descriptor-incomplete") return "Ask the host operator to resolve the incomplete launch record.";
  if (reason === "retiring") return "Wait for the host to finish retirement.";
  return "The Manager will retry verification automatically.";
}

function failure(reasonCode: DelegatedRecoveryReason, detail: string = reasonCode): CodedFailure {
  return { reasonCode, detail };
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
  hold(target: DelegatedRecoveryRecord["target"], failure: RecoveryFailure): void;
  stopped(): boolean;
};

export type DelegatedRecoveryRetry = {
  record: DelegatedRecoveryRecord;
  settledReason?: DelegatedRecoveryReason;
  due: number;
  delay: number;
};

const FIRST_MEMBER_RETRY_MS = 30_000;
const MAX_MEMBER_RETRY_MS = 600_000;

// A claim and a settlement can both advance the row revision without new execution evidence.
// Use their acknowledged revision and allow the host to echo our settlement reason in its scan.
function sameMemberAnswer(record: DelegatedRecoveryRecord, retry: DelegatedRecoveryRetry): boolean {
  const { reasonCode } = record;
  return hash(record) === hash({ ...retry.record, reasonCode: reasonCode === retry.settledReason ? reasonCode : retry.record.reasonCode });
}

async function verifyRuntime<T>(stage: "runtime load" | "runtime rebind", run: () => Promise<T>): Promise<{ value: T; failure?: never } | { failure: CodedFailure }> {
  const result = Promise.resolve().then(run).then(value => ({ value }), error => ({ failure:
    stage === "runtime load" && error instanceof RuntimeProviderUnavailable ? failure("provider-unknown", error.message) : failure("identity-unverified", `${stage} failed`) }));
  return withTimeout(result, 10_000, `${stage} timed out`)
    .catch(error => ({ failure: failure("identity-unverified", rejectionText(error)) }));
}

async function bindClaim(config: Readonly<ManagerConfig>, deps: RecoveryDeps, record: DelegatedRecoveryRecord, claimId: string): Promise<ManagedAgent | CodedFailure> {
  const { target, descriptor, localProof: expected, authority, startedAt, executionIdentityDigest } = record;
  if (!descriptor || !expected || !authority || !startedAt || !executionIdentityDigest) return failure("descriptor-incomplete");
  try {
    if (hash(await withTimeout(localProof(config, target), 10_000, "delegated recovery local proof timed out")) !== hash(expected)) return failure("store-unavailable");
  } catch {
    return failure("store-unavailable");
  }
  if (deps.stopped()) return failure("scope-changed");
  const loaded = await verifyRuntime("runtime load", () => deps.runtime(descriptor.runtimeKind));
  if (loaded.failure) return loaded.failure;
  if (deps.stopped()) return failure("scope-changed");
  const runtime = loaded.value;
  if (runtime.kind !== descriptor.runtimeKind || !runtime.rebindDelegated) return failure("provider-unknown");
  const rebound = await verifyRuntime("runtime rebind", () => runtime.rebindDelegated!({ target: { space: config.space, ...target }, runtimeKey: descriptor.runtimeKey, intentId: record.intentId, claimId, expectedExecutionIdentityDigest: executionIdentityDigest }));
  if (rebound.failure) return rebound.failure;
  const bound = rebound.value;
  if (bound.state === "held") return failure(bound.reason);
  const { handle } = bound;
  if (bound.executionIdentityDigest !== executionIdentityDigest || handle.name !== target.actor || handle.kind !== descriptor.runtimeKind || handle.reference !== undefined || handle.release !== undefined) return failure("identity-unverified");
  try {
    if (handle.status() !== "running") return failure("identity-unverified");
  } catch {
    return failure("identity-unverified", "runtime handle status check failed");
  }
  const launch = descriptor.launchIdentity;
  return { name: target.actor, id: principalKey(target.owner, target.actor).key, lifecycleUid: target.lifecycleUid, userOwner: target.owner,
    role: launch.role, agent: launch.agent, spawner: launch.spawner, authorityParent: launch.authorityParent, startedAt: Date.parse(startedAt),
    handedOff: true, delegated: true, handle,
    secretPaths: agentLifecycleSecretFilePaths(config.workspaceRoot, config.space, target.actor, target.lifecycleUid),
    launch: { runtime: descriptor.runtimeKind, model: launch.model, variant: launch.variant, events: launch.events,
      allowSubscribe: authority.allowSubscribe, allowPublish: authority.allowPublish, capabilities: authority.scope },
  };
}

async function recoverMember(config: Readonly<ManagerConfig>, deps: RecoveryDeps, binding: DelegatedRecoveryScanBinding, record: DelegatedRecoveryRecord, retry: DelegatedRecoveryRetry): Promise<RecoveryFailure | undefined> {
  if (record.phase === "terminal") return;
  if ((record.phase !== "bound" && record.phase !== "eligible") || !record.descriptor)
    return failure(record.phase === "retiring" ? "retiring" : record.reasonCode ?? "descriptor-incomplete");
  const occupant = deps.occupant(record.target);
  if (occupant === "bound" && record.phase === "bound") return;
  if (occupant !== "free") return failure("scope-changed");
  const { claimId, record: claimed } = await call(config, "claim", { scanBinding: binding, intentId: record.intentId, target: record.target,
    expectedRecoveryRevision: record.recoveryRevision, expectedOrigin: record.descriptor.origin, attemptId: mintLifecycleUid() });
  if (!sameMemberAnswer(claimed, { ...retry, record: { ...record, recoveryRevision: claimed.recoveryRevision } })) retry.delay = FIRST_MEMBER_RETRY_MS;
  retry.record = claimed;
  if (deps.stopped()) return;
  const agent = claimed.descriptorDigest === record.descriptorDigest && claimed.executionIdentityDigest === record.executionIdentityDigest && (claimed.phase === "bound" || claimed.phase === "eligible")
    ? await bindClaim(config, deps, claimed, claimId) : failure("scope-changed");
  if (deps.stopped()) return;
  try {
    const settled = await call(config, "settle", { claimId, expectedRecoveryRevision: claimed.recoveryRevision, settleId: mintLifecycleUid(),
      ...("reasonCode" in agent ? { observation: "held", reasonCode: agent.reasonCode } : { observation: "bound", executionIdentityDigest: claimed.executionIdentityDigest! }),
    });
    retry.record = { ...claimed, recoveryRevision: settled.recoveryRevision };
    if ("reasonCode" in agent) retry.settledReason = agent.reasonCode;
  } catch (error) {
    if ("reasonCode" in agent) return { ...agent, detail: `${agent.detail}. The host did not confirm this hold: ${rejectionText(error)}` };
    throw error;
  }
  if ("reasonCode" in agent) return agent;
  if (!deps.bind(agent)) return failure("scope-changed");
}

/** No local launch form participates in recovery. The host's durable scan owns admission until finish. */
export async function recoverDelegatedAgents(config: Readonly<ManagerConfig>, deps: RecoveryDeps, retries: Map<string, DelegatedRecoveryRetry>, now = () => performance.now()): Promise<boolean> {
  const snapshot = await scan(config, deps.stopped);
  if (!snapshot || deps.stopped()) return false;
  const { binding, members } = snapshot;
  const seen = new Set(members.map(record => record.intentId));
  for (const intentId of retries.keys()) if (!seen.has(intentId)) retries.delete(intentId);
  let held = !deps.scanned(members);
  for (const record of members) {
    if (deps.stopped()) return false;
    if (record.phase === "terminal") {
      retries.delete(record.intentId);
      continue;
    }
    const prior = retries.get(record.intentId);
    const unchanged = prior !== undefined && sameMemberAnswer(record, prior);
    if (unchanged && now() < prior.due) {
      held = true;
      continue;
    }
    const retry: DelegatedRecoveryRetry = { record, due: 0, delay: unchanged ? Math.min(prior.delay * 2, MAX_MEMBER_RETRY_MS) : FIRST_MEMBER_RETRY_MS };
    const reason = await recoverMember(config, deps, binding, record, retry).catch(error => ({ detail: rejectionText(error) }));
    if (deps.stopped()) return false;
    if (!reason) {
      retries.delete(record.intentId);
      continue;
    }
    retry.due = now() + retry.delay;
    retries.set(record.intentId, retry);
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
