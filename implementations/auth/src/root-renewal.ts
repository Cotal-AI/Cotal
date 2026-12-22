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
import {
  appendRenewalIntent,
  appendRenewalOutcome,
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
  // this stock build has no production path to start tag-policy enablement. The tag-policy census
  // in the auth smoke tree requires membership and issuance fencing before that changes.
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
    const recovery = await reconcileRenewalAudit(deps.barrierRegistry, args);
    const current = await observedRoot(deps, args);
    if (current === undefined)
      return releaseAfterRecoveryState(deps, args, recovery);
    if (current.row.exp - Date.now() > RENEWAL_WINDOW_MS)
      return releaseAfterRecoveryState(deps, args, recovery);
    await renewalPreflight(deps, args, current);
    const reason: RootRenewalReason = current.row.exp <= Date.now() ? "recovery-after-expiry" : "renewal-with-life-remaining";
    let intent: RootRenewalAuditEntry | undefined;
    let headWriteIssued = false;
    try {
      return await rotateRootCredential(deps.barrierRegistry, {
        owner: args.owner,
        actor: args.actor,
        lifecycleUid: args.lifecycleUid,
        from: current.credentialId,
        widening: false,
        renewal: {
          beforeHeadCas: async (newCredentialId, headRevision) => {
            currentGrant(deps, args);
            intent = renewalIntent({ ...args, oldCredentialId: current.credentialId, newCredentialId, reason, headRevision, at: Date.now() });
            // The audit append and head move are separate revisions, not an atomic transaction. An
            // intent never means success; the callback after cleanup appends the distinct outcome.
            await appendRenewalIntent(deps.barrierRegistry, args, intent);
            headWriteIssued = true;
          },
          beforeRelease: async () => {
            if (!intent) throw new EpEnvelopeError("internal", "root renewal reached its head CAS without an audit intent");
            currentGrant(deps, args);
            await appendRenewalOutcome(deps.barrierRegistry, args, intent, "committed");
          },
        },
      });
    } catch (error) {
      if (headWriteIssued && intent && error instanceof EpEnvelopeError && (error.code === "conflict" || error.code === "failed-precondition")) {
        const head = await readLifecycleHeadForOperation(deps.barrierRegistry, args.owner, args.actor);
        if (head?.mapping.lifecycleUid === args.lifecycleUid && head.mapping.currentCredentialId === intent.newCredentialId)
          return releaseAfterRecoveryLocked(deps, args);
        // The issued head write definitely lost and rotateRootCredential revoked its candidate.
        // Record that evidence, then take any winner only through the release check.
        await appendRenewalOutcome(deps.barrierRegistry, args, intent, "lost");
        return releaseAfterRecoveryLocked(deps, args);
      }
      throw error;
    }
  });
}

async function releaseAfterRecovery(deps: RenewalDeps, args: InteractiveRootArgs): Promise<string> {
  const audit = await readRenewalAudit(deps.barrierRegistry, args);
  if (!audit || audit.pending.length === 0) return ensureRootCredential(deps.mintRegistry, args, deps.repair);
  return deps.serialize(args.owner, args.actor, async () => {
    return releaseAfterRecoveryLocked(deps, args);
  });
}

async function releaseAfterRecoveryLocked(deps: RenewalDeps, args: InteractiveRootArgs): Promise<string> {
  const state = await reconcileRenewalAudit(deps.barrierRegistry, args);
  return releaseAfterRecoveryState(deps, args, state);
}

async function releaseAfterRecoveryState(deps: RenewalDeps, args: InteractiveRootArgs, state: "clear" | "undecided"): Promise<string> {
  if (state === "undecided")
    throw new EpEnvelopeError("unavailable", `root renewal for "${args.owner}/${args.actor}" has an unfinished intent whose head outcome is undecided; no root is released`);
  return ensureRootCredential(deps.mintRegistry, args, deps.repair);
}

export { RENEWAL_WINDOW_MS };
