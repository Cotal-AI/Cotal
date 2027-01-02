import { EpEnvelopeError } from "@cotal-ai/core";
import { credRowKey, parseLedgerRow, type CredentialLedgerRow } from "./credential-ledger.js";
import { findInteractiveActor, findManagedActor } from "./ledger.js";
import {
  assertOrdinaryRegistryMutation,
  observeGate,
  readLifecycleHeadForOperation,
  registryStores,
  type LifecycleRegistry,
} from "./lifecycle-registry.js";
import { ensureRootCredential } from "./root-credential.js";
import { rotateRootCredential } from "./root-rotation.js";
import type { CredentialRelease } from "./release-policy.js";
import {
  appendRenewalIntent,
  appendRenewalOutcome,
  preflightRenewalAudit,
  readRenewalAudit,
  reconcileRenewalAudit,
  renewalIntent,
  type RootRenewalAuditEntry,
  type RootRenewalReason,
} from "./root-renewal-audit.js";

const RENEWAL_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

interface InteractiveRootArgs {
  owner: string;
  actor: string;
  lifecycleUid: string;
  managerInstance: string;
}

interface RenewalDeps {
  dir: string;
  mintRegistry: LifecycleRegistry;
  barrierRegistry: LifecycleRegistry;
  serialize<T>(owner: string, actor: string, run: () => Promise<T>): Promise<T>;
  repair?: Parameters<typeof ensureRootCredential>[2];
  policy?: CredentialRelease;
}

async function rootRow(reg: LifecycleRegistry, lifecycleUid: string, credentialId: string): Promise<CredentialLedgerRow> {
  const key = credRowKey(lifecycleUid, credentialId);
  const entry = await registryStores(reg).authKv.get(key);
  if (!entry || entry.operation !== "PUT")
    throw new EpEnvelopeError("failed-precondition", `the current root row ${key} is absent or carries a deletion marker; renewal writes nothing`);
  return parseLedgerRow(entry.value, key);
}

function currentGrant(deps: RenewalDeps, args: InteractiveRootArgs): void {
  const row = findInteractiveActor(deps.dir, args.owner, args.actor);
  if (!row) {
    if (findManagedActor(deps.dir, args.owner, args.actor))
      throw new EpEnvelopeError("permission-denied", `actor "${args.actor}" is managed and cannot rotate its root on interactive renewal`);
    throw new EpEnvelopeError("permission-denied", `actor "${args.actor}" has no current interactive grant; renewal writes nothing`);
  }
  if (row.lifecycleUid !== args.lifecycleUid)
    throw new EpEnvelopeError("permission-denied", `actor "${args.actor}" is not current at lifecycle ${args.lifecycleUid}; renewal writes nothing`);
}

async function observedRoot(deps: RenewalDeps, args: InteractiveRootArgs): Promise<{ credentialId: string; row: CredentialLedgerRow } | undefined> {
  await assertOrdinaryRegistryMutation(deps.barrierRegistry, args);
  const head = await readLifecycleHeadForOperation(deps.barrierRegistry, args.owner, args.actor);
  if (head === undefined || head.mapping.currentCredentialId === undefined) return undefined;
  if (head.mapping.state !== "active" || head.mapping.lifecycleUid !== args.lifecycleUid) return undefined;
  const credentialId = head.mapping.currentCredentialId;
  const row = await rootRow(deps.barrierRegistry, head.mapping.lifecycleUid, credentialId);
  if (row.holderPrincipal !== `${args.owner}.${args.actor}` || row.lifecycleUid !== args.lifecycleUid
      || row.sourceChain.length !== 1 || row.sourceChain[0] !== "root")
    throw new EpEnvelopeError("failed-precondition", `the current credential for "${args.owner}/${args.actor}" is not this lifecycle's root; renewal writes nothing`);
  return { credentialId, row };
}

async function renewalPreflight(deps: RenewalDeps, args: InteractiveRootArgs, observed: { credentialId: string; row: CredentialLedgerRow }): Promise<void> {
  currentGrant(deps, args);
  const head = await readLifecycleHeadForOperation(deps.barrierRegistry, args.owner, args.actor);
  if (head === undefined || head.mapping.state !== "active" || head.mapping.lifecycleUid !== args.lifecycleUid
      || head.mapping.currentCredentialId !== observed.credentialId)
    throw new EpEnvelopeError("failed-precondition", `root renewal for "${args.owner}/${args.actor}" requires an ACTIVE head at uid ${args.lifecycleUid}; renewal writes nothing`);
  if (observed.row.state !== "active")
    throw new EpEnvelopeError("permission-denied", `the current root credential for "${args.owner}/${args.actor}" is ${observed.row.state}; renewal writes nothing`);
  // The issuer can check the policy before reissue and release, but the product opens no policy store.
  const gate = await observeGate(deps.barrierRegistry, args.lifecycleUid);
  if (gate?.row.state !== "open")
    throw new EpEnvelopeError("permission-denied", `root renewal requires an open issuance gate at ${args.lifecycleUid}; renewal writes nothing`);
}

/**
 * Return the interactive lifecycle's root, rotating it inside the authority plane's per-alias
 * serialization when no more than 30 days remain. All renewal-only refusals precede staging.
 */
export async function interactiveRootCredential(deps: RenewalDeps, args: InteractiveRootArgs, renewal: boolean): Promise<string> {
  if (!renewal)
    return releaseAfterRecovery(deps, args);
  const observed = await observedRoot(deps, args);
  if (observed === undefined || observed.row.exp - Date.now() > RENEWAL_WINDOW_MS)
    return releaseAfterRecovery(deps, args);
  return deps.serialize(args.owner, args.actor, async () => {
    // An undecided candidate remains eligible at the same old-head pin. This new renewal may
    // proceed; the head CAS admits at most one, and later recovery closes the other honestly.
    await reconcileRenewalAudit(deps.barrierRegistry, args);
    const current = await observedRoot(deps, args);
    if (current === undefined)
      return releaseChecked(deps, args, true);
    if (current.row.exp - Date.now() > RENEWAL_WINDOW_MS)
      return releaseChecked(deps, args, true);
    await renewalPreflight(deps, args, current);
    const reason: RootRenewalReason = current.row.exp <= Date.now() ? "recovery-after-expiry" : "renewal-with-life-remaining";
    let intent: RootRenewalAuditEntry | undefined;
    let headLost: EpEnvelopeError | undefined;
    try {
      return await rotateRootCredential(deps.barrierRegistry, {
        owner: args.owner,
        actor: args.actor,
        lifecycleUid: args.lifecycleUid,
        from: current.credentialId,
        widening: false,
        renewal: {
          beforeStage: () => preflightRenewalAudit(deps.barrierRegistry, {
            ...args, oldCredentialId: current.credentialId, reason, at: Date.now(),
          }),
          beforeHeadCas: async (newCredentialId, headRevision) => {
            currentGrant(deps, args);
            const nextIntent = renewalIntent({ ...args, oldCredentialId: current.credentialId, newCredentialId, reason, headRevision, at: Date.now() });
            // The audit append and head move are separate revisions, not an atomic transaction. An
            // intent never means success; the callback after cleanup appends the distinct outcome.
            await appendRenewalIntent(deps.barrierRegistry, args, nextIntent);
            intent = nextIntent;
          },
          onHeadLoss: async (_newCredentialId, error) => {
            if (!intent) throw new EpEnvelopeError("internal", "root renewal lost its head CAS without a durable audit intent");
            await appendRenewalOutcome(deps.barrierRegistry, args, intent, "lost");
            headLost = error;
          },
          beforeRelease: async () => {
            if (!intent) throw new EpEnvelopeError("internal", "root renewal reached its head CAS without an audit intent");
            currentGrant(deps, args);
            await appendRenewalOutcome(deps.barrierRegistry, args, intent, "committed");
          },
        },
      }, deps.policy);
    } catch (error) {
      if (headLost === error) return releaseChecked(deps, args, true);
      throw error;
    }
  });
}

async function releaseAfterRecovery(deps: RenewalDeps, args: InteractiveRootArgs): Promise<string> {
  return releaseChecked(deps, args, false);
}

async function releaseChecked(deps: RenewalDeps, args: InteractiveRootArgs, locked: boolean): Promise<string> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = await readLifecycleHeadForOperation(deps.barrierRegistry, args.owner, args.actor);
    const audit = await readRenewalAudit(deps.barrierRegistry, args);
    const observed = await readLifecycleHeadForOperation(deps.barrierRegistry, args.owner, args.actor);
    const sameHead = before === undefined ? observed === undefined : observed?.revision === before.revision
      && observed.mapping.currentCredentialId === before.mapping.currentCredentialId;
    if (!sameHead) continue;
    if (audit && audit.pending.length > 0) {
      if (!locked) return deps.serialize(args.owner, args.actor, () => releaseChecked(deps, args, true));
      const state = await reconcileRenewalAudit(deps.barrierRegistry, args);
      if (state === "undecided")
        throw new EpEnvelopeError("unavailable", `root renewal for "${args.owner}/${args.actor}" has an unfinished intent whose head outcome is undecided; no root is released`);
      continue;
    }
    currentGrant(deps, args);
    const credentialId = await ensureRootCredential(deps.mintRegistry, args, deps.repair, deps.policy);
    if (observed?.mapping.currentCredentialId === undefined || credentialId === observed.mapping.currentCredentialId) return credentialId;
  }
  throw new EpEnvelopeError("unavailable", `the root head for "${args.owner}/${args.actor}" kept moving while renewal cleanup was checked; no root is released`);
}

export { RENEWAL_WINDOW_MS };
