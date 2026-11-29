import { credRowKey, epAuthBucket, issuanceGateKey, type ServiceRegistrationWitness } from "@cotal-ai/core";
import { registryStores } from "./lifecycle-registry.js";
import type { Bound } from "./service-host-serving.js";
import { nameOf, readAssignment } from "./service-host-kernel.js";
import { readRegistryServiceRoot } from "./service-root-reader.js";
import { bounded, leader, readyBefore, scopeCovers, type Ctx, type EndpointRow } from "./service-write.js";
import { publishRootRenewalStep, ROOT_RENEWAL_BUDGET_MS, rootRenewalDue } from "./root-renewal-write.js";

/** Extend the root before the expiry mirror. Only a fresh authorized use can reconcile a partial pair. */
export async function renewServiceRoot(ctx: Ctx, b: Bound, witness: ServiceRegistrationWitness,
  gate: { row: EndpointRow; revision: number }, ttlMs: number, ownerStillGranted: () => boolean): Promise<void> {
  ctx = { ...ctx, deadlineMs: Math.min(ctx.deadlineMs, Date.now() + ROOT_RENEWAL_BUDGET_MS) };
  const reg = ctx.h.registry, { space, jsm } = registryStores(reg);
  const rootKey = credRowKey(b.binding.lifecycleUid, witness.rootCredentialId), nativeKey = issuanceGateKey(b.binding.lifecycleUid);
  const mirrorKey = b.epgate.key, mirrorExp = gate.row.serviceAuthority.rootExpiresAt! * 1000;
  const deadline = performance.now() + ctx.deadlineMs - Date.now();
  if (ctx.h.writes === undefined || ![rootKey, nativeKey, mirrorKey].every(key => scopeCovers(ctx.h.writes!, "auth", key))) return;
  const info = await bounded(ctx, () => jsm.streams.info(`KV_${epAuthBucket(space)}`));
  if (!info.ok) return;
  const sequence = info.value.state.last_seq;
  const proof = () => bounded(ctx, () => readRegistryServiceRoot(reg, b.binding, witness.rootCredentialId, Date.now()));
  const initial = await proof();
  if (!initial.ok) return;
  const current = initial.value;
  const root = await leader(ctx, "auth", rootKey), native = await leader(ctx, "auth", nativeKey);
  const mirror = await leader(ctx, "auth", mirrorKey);
  if (root.state !== "value" || root.revision !== current.rootRevision || native.state !== "value" || native.revision !== current.gateRevision
    || mirror.state !== "value" || mirror.revision !== gate.revision || !Number.isSafeInteger(sequence)) return;
  const rootRow = root.value as { exp: number };
  const recheck = async (gateRevision: number, rootRevision: number) => {
    const a = await readAssignment(ctx, b.binding.endpoint, b.binding.instanceId);
    const n = await nameOf(ctx, b.binding.endpoint);
    const checked = await proof();
    if (!checked.ok) return false;
    const p = checked.value;
    await readyBefore(ctx);
    const now = Date.now(), approvalExp = gate.row.serviceAuthority.approvalExpiresAt;
    return ownerStillGranted() && a.state === "value" && a.row.state === "bound" && a.row.cancel === null && a.row.assignmentDigest === b.binding.assignmentDigest
      && n?.owner === b.binding.owner && n.revision === witness.nameAuthorityRevision
      && p.uidRevision === current.uidRevision && p.headRevision === current.headRevision && p.gateRevision === gateRevision && p.rootRevision === rootRevision
      && (approvalExp === null || approvalExp * 1000 > now) && rootRenewalDue(mirrorExp, now);
  };
  const oldRoot = current.expiresAt * 1000;
  if (oldRoot < mirrorExp || (oldRoot === mirrorExp && !rootRenewalDue(rootRow.exp, Date.now()))) return;
  if (!await recheck(native.revision, root.revision)) return;
  const touched = await publishRootRenewalStep(reg, nativeKey, native.bytes, native.revision, sequence, deadline, mirrorExp);
  if (touched === undefined || !await recheck(touched, root.revision)) return;
  let committed = touched, target = oldRoot;
  if (oldRoot === mirrorExp) {
    const exp = Date.now() + ttlMs;
    target = Math.floor(exp / 1000) * 1000;
    if (target <= mirrorExp) return;
    const wrote = await publishRootRenewalStep(reg, rootKey, new TextEncoder().encode(JSON.stringify({ ...rootRow, exp })), root.revision, touched, deadline, mirrorExp);
    if (wrote === undefined || !await recheck(touched, wrote)) return;
    committed = wrote;
  }
  const next = new TextEncoder().encode(JSON.stringify({ ...gate.row,
    serviceAuthority: { ...gate.row.serviceAuthority, rootExpiresAt: target / 1000 } }));
  b.epgate.parse(next);
  await publishRootRenewalStep(reg, mirrorKey, next, gate.revision, committed, deadline, mirrorExp);
}
