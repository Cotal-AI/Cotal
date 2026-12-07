import type { KV } from "@nats-io/kv";
import {
  agentIdentityKey, canonicalJson, contractDigest, createRowByteIdempotent, credRowKey, isCasLoss, parseAgentIdentityRecord,
  parseLedgerRow, principalKey, readRecordLeader, uidReservationKey,
} from "@cotal-ai/core";
import {
  linkCustody, linkPlan, linkTarget, parseLinkJournal, refuseLink, releasePins,
  type LinkCustody, type LinkJournal, type LinkPlan, type LinkTarget, type ReleasePins,
} from "./agent-link-rows.js";
import {
  observeGate, readLifecycleHeadForOperation, readUidReservation, registryStores, type LifecycleRegistry,
} from "./lifecycle-registry.js";

const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { fatal: true });
const encode = (value: unknown) => enc.encode(canonicalJson(value));
// Owner question 1: the foundation is private; the wire contract stays unchanged.
const journalKey = (target: LinkTarget) => `agentlinkjournal.${target.agentUid}.${target.operationId}`;

async function entry(kv: KV, key: string) {
  const found = await kv.get(key);
  if (found && found.operation !== "PUT") refuseLink("has a deleted private row");
  return found;
}

function readJson(value: Uint8Array): unknown {
  try { return JSON.parse(dec.decode(value)); } catch { return refuseLink("has malformed private JSON"); }
}

async function descriptor(kv: KV, target: LinkTarget) {
  const found = await entry(kv, journalKey(target));
  return found ? { row: parseLinkJournal(readJson(found.value), target), revision: found.revision } : undefined;
}

async function createExact(kv: KV, key: string, value: unknown): Promise<number> {
  const object: unknown = JSON.parse(canonicalJson(value));
  await createRowByteIdempotent(kv, key, object);
  const found = await entry(kv, key);
  if (!found || canonicalJson(readJson(found.value)) !== canonicalJson(object)) return refuseLink("private row moved after create");
  return found.revision;
}

export function readAgentLinkJournal(reg: LifecycleRegistry, expected: LinkTarget) {
  const { authKv, space } = registryStores(reg);
  return descriptor(authKv, linkTarget(expected, space));
}

function proofPin(plan: LinkPlan) {
  return {
    key: `agentlinkproof.${plan.authorization.proofDigest.slice("sha256:".length)}`,
    row: { v: 1, planDigest: contractDigest(plan) },
  };
}

/** Record an already verified intent. No caller-supplied digest can substitute for verification. */
export async function reserveAgentLinkJournal(reg: LifecycleRegistry, input: LinkPlan): Promise<void> {
  const { authKv, space } = registryStores(reg);
  const plan = linkPlan(JSON.parse(canonicalJson(input)), space);
  const target = linkTarget(plan, space);
  const saved = await descriptor(authKv, target);
  if (saved) {
    if (canonicalJson(linkPlan(saved.row, space)) !== canonicalJson(plan)) refuseLink("journal belongs to a different intent");
    return;
  }
  // Owner question 4: a verified proof binds one exact request and operation.
  const proof = proofPin(plan);
  await createExact(authKv, proof.key, proof.row);
  // Owner question 2: private rows are closed and versioned from their first write.
  if (plan.expectedIdentityRevision === 0) {
    await createExact(authKv, `agentlinkreserve.${plan.agentUid}`, { v: 1, ...target });
  }
  const key = journalKey(target);
  try {
    await authKv.put(key, encode({ v: 1, ...plan, stage: "reserved" } satisfies LinkJournal), { previousSeq: 0 });
  } catch (error) {
    if (!isCasLoss(error)) throw error;
    const saved = await descriptor(authKv, target);
    if (!saved || canonicalJson(linkPlan(saved.row, space)) !== canonicalJson(plan)) refuseLink("journal belongs to a different intent");
  }
}

async function authorizedJournal(kv: KV, target: LinkTarget, proofDigest: string) {
  const found = await descriptor(kv, target);
  // Owner question 4: a verified proof binds one exact request and operation.
  if (!found || found.row.authorization.proofDigest !== proofDigest) return refuseLink("proof does not match the journal");
  const proof = proofPin(linkPlan(found.row, target.space));
  const pin = await entry(kv, proof.key);
  if (!pin || canonicalJson(readJson(pin.value)) !== canonicalJson(proof.row)) return refuseLink("proof is not pinned to the journal");
  return found;
}

export async function bindAgentLinkIncarnation(
  reg: LifecycleRegistry, expected: LinkTarget, proofDigest: string, custody: LinkCustody,
): Promise<number> {
  const { authKv, jsm, space } = registryStores(reg);
  const target = linkTarget(expected, space);
  const supplied = canonicalJson(linkCustody(custody));
  const { row } = await authorizedJournal(authKv, target, proofDigest);
  // Owner question 5: pin the original custody and delegation, including an independent root.
  if (canonicalJson(row.custody) !== supplied) return refuseLink("custody does not match the journal");
  const reservation = await readRecordLeader(jsm, space, uidReservationKey(target.lifecycleUid));
  const uid = await readUidReservation(reg, target.lifecycleUid);
  if (!reservation || uid?.owner !== target.owner || uid.actor !== target.actor) return refuseLink("does not own the lifecycle reservation");
  const bindingRevision = await createExact(authKv, `agentlinkbinding.${target.lifecycleUid}`, {
    v: 1, ...target, custody: row.custody, reservationRevision: reservation.revision,
  });
  const saved = await authorizedJournal(authKv, target, proofDigest);
  if (saved.row.stage === "reserved") {
    await updateJournal(authKv, target, { ...saved.row, stage: "bound", bindingRevision }, saved.revision);
  } else if (saved.row.bindingRevision !== bindingRevision) return refuseLink("binding revision does not match the journal");
  return bindingRevision;
}

async function updateJournal(kv: KV, target: LinkTarget, next: LinkJournal, revision: number): Promise<number> {
  try {
    return await kv.update(journalKey(target), encode(next), revision);
  } catch (error) {
    if (!isCasLoss(error)) throw error;
    const saved = await descriptor(kv, target);
    if (saved && canonicalJson(saved.row) === canonicalJson(next)) return saved.revision;
    return refuseLink("journal changed during the operation");
  }
}

async function assertReleasePins(reg: LifecycleRegistry, row: LinkJournal, pins: ReleasePins, now: number): Promise<void> {
  const { authKv, jsm, space } = registryStores(reg);
  const identityKey = agentIdentityKey(row.agentUid);
  const rootKey = credRowKey(row.lifecycleUid, pins.rootId);
  const [identity, binding, head, gate, root, reservation, identityReservation] = await Promise.all([
    entry(authKv, identityKey), entry(authKv, `agentlinkbinding.${row.lifecycleUid}`),
    readLifecycleHeadForOperation(reg, row.owner, row.actor), observeGate(reg, row.lifecycleUid), entry(authKv, rootKey),
    readRecordLeader(jsm, space, uidReservationKey(row.lifecycleUid)),
    entry(authKv, `agentlinkreserve.${row.agentUid}`),
  ]);
  if (row.stage === "reserved" || !binding || binding.revision !== row.bindingRevision || !reservation || !identity || !identityReservation ||
      identity.revision !== pins.identityRevision || identity.revision <= row.expectedIdentityRevision ||
      !head || head.revision !== pins.headRevision || !gate || gate.revision !== pins.gateRevision ||
      !root || root.revision !== pins.rootRevision) {
    return refuseLink("release pins are stale or unavailable");
  }
  const target = linkTarget(row, space);
  const expectedBinding = { v: 1, ...target, custody: row.custody, reservationRevision: reservation.revision };
  const id = parseAgentIdentityRecord(identityKey, readJson(identity.value));
  const cred = parseLedgerRow(root.value, rootKey);
  if (canonicalJson(readJson(identityReservation.value)) !== canonicalJson({ v: 1, ...target }) ||
      canonicalJson(readJson(binding.value)) !== canonicalJson(expectedBinding) || id.state !== "active" ||
      id.owner !== row.owner || id.linkSeq !== row.linkSeq || id.current.actor !== row.actor || id.current.lifecycleUid !== row.lifecycleUid ||
      head.mapping.state !== "active" || head.mapping.lifecycleUid !== row.lifecycleUid || head.mapping.managerInstance !== row.custody.managerInstance ||
      head.mapping.currentCredentialId !== pins.rootId || gate.row.state !== "open" || cred.state !== "active" || cred.exp <= now ||
      cred.holderPrincipal !== principalKey(row.owner, row.actor).key || cred.sourceChain.length !== 1 || cred.sourceChain[0] !== "root") {
    return refuseLink("release pins do not describe the exact active incarnation");
  }
}

/** Record the initial winner. The marker is private evidence and cannot authorize issuance. */
export async function recordAgentLinkWinner(
  reg: LifecycleRegistry, expected: LinkTarget, proofDigest: string, release: ReleasePins, now: number,
): Promise<number> {
  const { authKv, space } = registryStores(reg);
  const target = linkTarget(expected, space);
  const pins = releasePins(JSON.parse(canonicalJson(release)));
  if (!Number.isSafeInteger(now) || now < 1) return refuseLink("requires a valid authority clock");
  const saved = await authorizedJournal(authKv, target, proofDigest);
  const { row } = saved;
  // Owner question 2: one create-only winner per agent ID until exact retirement exists.
  if (row.expectedIdentityRevision !== 0 || row.linkSeq !== 1) return refuseLink("cannot replace a winner without exact retirement");
  if (row.stage === "reserved") return refuseLink("cannot record a winner without a binding");
  if (row.stage === "release-prepared" && canonicalJson(row.pins) !== canonicalJson(pins)) return refuseLink("release pins changed after preparation");
  await assertReleasePins(reg, row, pins, now);
  const prepared = { ...row, stage: "release-prepared", pins } as const;
  const journalRevision = row.stage === "bound" ? await updateJournal(authKv, target, prepared, saved.revision) : saved.revision;
  if (row.stage === "bound") await assertReleasePins(reg, prepared, pins, now);
  // Owner question 2: one create-only winner per agent ID until exact retirement exists.
  const revision = await createExact(authKv, `agentlinkwinner.${target.agentUid}`, {
    v: 1, ...target, journalRevision, bindingRevision: row.bindingRevision, pins,
  });
  await assertReleasePins(reg, prepared, pins, now);
  return revision;
}
