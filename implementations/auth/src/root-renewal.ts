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
  membership?: (owner: string) => Promise<void>;
  repair?: () => readonly [row: ReturnType<typeof findInteractiveActor>, space: string];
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

async function renewalPreflight(deps: RenewalDeps, args: InteractiveRootArgs): Promise<{ credentialId: string; row: CredentialLedgerRow } | undefined> {
  currentGrant(deps, args);
  await deps.membership?.(args.owner);
  await assertOrdinaryRegistryMutation(deps.barrierRegistry, args);
  const head = await readLifecycleHeadForOperation(deps.barrierRegistry, args.owner, args.actor);
  if (head === undefined || head.mapping.currentCredentialId === undefined) return undefined;
  if (head.mapping.state !== "active" || head.mapping.lifecycleUid !== args.lifecycleUid)
    throw new EpEnvelopeError("failed-precondition", `root renewal for "${args.owner}/${args.actor}" requires an ACTIVE head at uid ${args.lifecycleUid}; renewal writes nothing`);
  const credentialId = head.mapping.currentCredentialId;
  const row = await rootRow(deps.barrierRegistry, args.lifecycleUid, credentialId);
  if (row.state !== "active")
    throw new EpEnvelopeError("permission-denied", `the current root credential for "${args.owner}/${args.actor}" is ${row.state}; renewal writes nothing`);
  if (row.holderPrincipal !== `${args.owner}.${args.actor}` || row.lifecycleUid !== args.lifecycleUid
      || row.sourceChain.length !== 1 || row.sourceChain[0] !== "root")
    throw new EpEnvelopeError("failed-precondition", `the current credential for "${args.owner}/${args.actor}" is not this lifecycle's root; renewal writes nothing`);
  const gate = await observeGate(deps.barrierRegistry, args.lifecycleUid);
  if (gate?.row.state !== "open")
    throw new EpEnvelopeError("permission-denied", `root renewal requires an open issuance gate at ${args.lifecycleUid}; renewal writes nothing`);
  return { credentialId, row };
}

/**
 * Return the interactive lifecycle's root, rotating it inside the authority plane's per-alias
 * serialization when no more than 30 days remain. All renewal-only refusals precede staging.
 */
export function interactiveRootCredential(deps: RenewalDeps, args: InteractiveRootArgs, renewal: boolean): Promise<string> {
  if (!renewal)
    return ensureRootCredential(deps.mintRegistry, args, deps.repair);
  return deps.serialize(args.owner, args.actor, async () => {
    await reconcileRenewalAudit(deps.barrierRegistry, args);
    const observed = await renewalPreflight(deps, args);
    if (observed === undefined)
      return ensureRootCredential(deps.mintRegistry, args, deps.repair);
    if (observed.row.exp - Date.now() > RENEWAL_WINDOW_MS)
      return ensureRootCredential(deps.mintRegistry, args, deps.repair);
    const reason: RootRenewalReason = observed.row.exp <= Date.now() ? "recovery-after-expiry" : "renewal-with-life-remaining";
    let intent: RootRenewalAuditEntry | undefined;
    try {
      return await rotateRootCredential(deps.barrierRegistry, {
        owner: args.owner,
        actor: args.actor,
        lifecycleUid: args.lifecycleUid,
        from: observed.credentialId,
        widening: false,
        beforeHeadMove: async () => { currentGrant(deps, args); await deps.membership?.(args.owner); },
        beforeHeadCas: async (newCredentialId) => {
          intent = renewalIntent({ ...args, oldCredentialId: observed.credentialId, newCredentialId, reason, at: Date.now() });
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
