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
  // this stock build has no production path to start tag-policy enablement. The source census in
  // tag-store-policy-head.smoke.ts requires membership and issuance fencing before that changes.
  const gate = await observeGate(deps.barrierRegistry, args.lifecycleUid);
  if (gate?.row.state !== "open")
    throw new EpEnvelopeError("permission-denied", `root renewal requires an open issuance gate at ${args.lifecycleUid}; renewal writes nothing`);
}

/**
 * Return the interactive lifecycle's root, rotating it inside the authority plane's per-alias
 * serialization when no more than 30 days remain. All renewal-only refusals precede staging.
 */
export function interactiveRootCredential(deps: RenewalDeps, args: InteractiveRootArgs, renewal: boolean): Promise<string> {
  if (!renewal)
    return ensureRootCredential(deps.mintRegistry, args, deps.repair);
  const observed = await observedRoot(deps, args);
  if (observed === undefined || observed.row.exp - Date.now() > RENEWAL_WINDOW_MS)
    return ensureRootCredential(deps.mintRegistry, args, deps.repair);
  return deps.serialize(args.owner, args.actor, async () => {
    await reconcileRenewalAudit(deps.barrierRegistry, args);
    const current = await observedRoot(deps, args);
    if (current === undefined)
      return ensureRootCredential(deps.mintRegistry, args, deps.repair);
    if (current.row.exp - Date.now() > RENEWAL_WINDOW_MS)
      return ensureRootCredential(deps.mintRegistry, args, deps.repair);
    await renewalPreflight(deps, args, current);
    const reason: RootRenewalReason = current.row.exp <= Date.now() ? "recovery-after-expiry" : "renewal-with-life-remaining";
    let intent: RootRenewalAuditEntry | undefined;
    try {
      return await rotateRootCredential(deps.barrierRegistry, {
        owner: args.owner,
        actor: args.actor,
        lifecycleUid: args.lifecycleUid,
        from: current.credentialId,
        widening: false,
        beforeHeadMove: async () => { currentGrant(deps, args); },
        beforeHeadCas: async (newCredentialId) => {
          intent = renewalIntent({ ...args, oldCredentialId: current.credentialId, newCredentialId, reason, at: Date.now() });
          // The audit append and head move are separate revisions, not an atomic transaction. An
          // intent never means success; the callback after the CAS appends the distinct outcome.
          await appendRenewalIntent(deps.barrierRegistry, args, intent);
        },
        afterHeadCas: async () => {
          if (!intent) throw new EpEnvelopeError("internal", "root renewal reached its head CAS without an audit intent");
          await appendRenewalOutcome(deps.barrierRegistry, args, intent, "committed");
        },
      });
    } catch (error) {
      if (intent && error instanceof EpEnvelopeError && error.code === "conflict") {
        await appendRenewalOutcome(deps.barrierRegistry, args, intent, "lost");
        return ensureRootCredential(deps.mintRegistry, args, deps.repair);
      }
      throw error;
    }
  });
}

export { RENEWAL_WINDOW_MS };
