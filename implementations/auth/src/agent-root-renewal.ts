import { issuanceGateKey, parseIssuanceGate } from "@cotal-ai/core";
import { readLifecycleHeadForOperation, registryStores, type LifecycleRegistry } from "./lifecycle-registry.js";
import { credRowKey, parseLedgerRow } from "./credential-ledger.js";
import { publishRootRenewalStep, ROOT_RENEWAL_BUDGET_MS, rootRenewalDue } from "./root-renewal-write.js";

/** Renew only the exact stamped agent root. Any failure leaves the current exchange to its
 * ordinary live-root checks. A freeze that wins cannot be followed by a successful extension. */
export async function renewAgentRoot(reg: LifecycleRegistry, target: { owner: string; actor: string; lifecycleUid: string; credentialId: string },
  ttlMs: number, recheck: () => Promise<void>): Promise<void> {
  const { owner, actor, lifecycleUid, credentialId } = target;
  const { authKv } = registryStores(reg);
  const key = credRowKey(lifecycleUid, credentialId), gateKey = issuanceGateKey(lifecycleUid);
  const deadline = performance.now() + ROOT_RENEWAL_BUDGET_MS;
  const root = await authKv.get(key);
  if (!root || root.operation !== "PUT") return;
  const row = parseLedgerRow(root.value, key);
  if (row.state !== "active" || row.holderPrincipal !== `${owner}.${actor}` || row.sourceChain.length !== 1
    || row.sourceChain[0] !== "root" || !rootRenewalDue(row.exp, Date.now())) return;
  const gate = await authKv.get(gateKey);
  if (!gate || gate.operation !== "PUT" || parseIssuanceGate(gate.value, gateKey, lifecycleUid).state !== "open") return;
  const readHead = () => readLifecycleHeadForOperation(reg, owner, actor);
  const head = await readHead();
  if (head?.mapping.state !== "active" || head.mapping.lifecycleUid !== lifecycleUid || head.mapping.currentCredentialId !== credentialId) return;
  await recheck();
  const touched = await publishRootRenewalStep(reg, gateKey, gate.value, gate.revision, undefined, deadline, row.exp);
  if (touched === undefined) return;
  if ((await readHead())?.revision !== head.revision) return;
  await recheck();
  const exp = Date.now() + ttlMs;
  if (exp <= row.exp) return;
  await publishRootRenewalStep(reg, key, new TextEncoder().encode(JSON.stringify({ ...row, exp })), root.revision, touched, deadline, row.exp);
}
