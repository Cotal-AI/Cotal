import type { KV } from "@nats-io/kv";
import {
  agentChainKey, agentIdentityKey, canonicalJson, contractDigest, createRowByteIdempotent, credRowKey, decideAgentLink, EpEnvelopeError, isCasLoss,
  parseAgentIdentityRecord, parseLedgerRow, principalKey, readRecordLeader, uidReservationKey,
  type AgentChainEntry, type AgentIdentityRecord, type AgentLinkRequest,
} from "@cotal-ai/core";
import {
  assertServiceInstanceSpace, linkCustody, linkPlan, linkTarget, parseLinkJournal, refuseLink, releasePins,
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
const bindingKey = (lifecycleUid: string) => `agentlinkbinding.${lifecycleUid}`;
const winnerKey = (agentUid: string) => `agentlinkwinner.${agentUid}`;
type Run = { owner: string; actor: string; lifecycleUid: string };
type SavedJournal = { row: LinkJournal; revision: number };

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

/**
 * The admission gate for a root mint. An unbound lifecycle mints as before. A bound one needs the
 * switch on, which this release's reader never returns, so a bound lifecycle holds.
 */
export async function agentLinkAdmission(reg: LifecycleRegistry, lifecycleUid: string): Promise<"unbound" | "bound"> {
  if (!await entry(registryStores(reg).authKv, bindingKey(lifecycleUid))) return "unbound";
  if (!(await readAgentLinkSwitch(reg)).enabled) return refuseLink("is held: linking is not enabled in this space");
  return "bound";
}

/** Absent means off. This release reads only the off shape; it cannot serve an enabled space. */
export async function readAgentLinkSwitch(reg: LifecycleRegistry): Promise<{ enabled: boolean; revision: number }> {
  const { authKv } = registryStores(reg);
  const found = await entry(authKv, "agentlink.enable");
  if (!found) return { enabled: false, revision: 0 };
  const row = readJson(found.value);
  if (!row || typeof row !== "object" || Array.isArray(row) || Object.keys(row).length !== 2 ||
      (row as { v?: unknown }).v !== 1 || typeof (row as { enabled?: unknown }).enabled !== "boolean") {
    return refuseLink("switch has an unsupported shape");
  }
  if ((row as { enabled: boolean }).enabled) return refuseLink("switch is enabled, which this release cannot serve");
  return { enabled: false, revision: found.revision };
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
  const bindingRevision = await createExact(authKv, bindingKey(target.lifecycleUid), {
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
    entry(authKv, identityKey), entry(authKv, bindingKey(row.lifecycleUid)),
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
  assertServiceInstanceSpace(row.custody.managerInstance, space);
  const expectedBinding = { v: 1, ...target, custody: row.custody, reservationRevision: reservation.revision };
  const id = parseAgentIdentityRecord(identityKey, readJson(identity.value));
  const cred = parseLedgerRow(root.value, rootKey);
  const reserved = readJson(identityReservation.value) as Partial<LinkTarget>;
  const reservedHere = row.expectedIdentityRevision === 0
    ? canonicalJson(reserved) === canonicalJson({ v: 1, ...target })
    : reserved.space === space && reserved.agentUid === row.agentUid && reserved.owner === row.owner;
  if (!reservedHere ||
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
  if (row.stage === "reserved") return refuseLink("cannot record a winner without a binding");
  if (row.stage === "release-prepared" && canonicalJson(row.pins) !== canonicalJson(pins)) return refuseLink("release pins changed after preparation");
  await assertReleasePins(reg, row, pins, now);
  const prepared = { ...row, stage: "release-prepared", pins } as const;
  const journalRevision = row.stage === "bound" ? await updateJournal(authKv, target, prepared, saved.revision) : saved.revision;
  if (row.stage === "bound") await assertReleasePins(reg, prepared, pins, now);
  const value = { v: 1, ...target, journalRevision, bindingRevision: row.bindingRevision, pins };
  // Owner question 2: the first link creates the winner; a successor replaces it only after
  // its identity CAS made it the current link, which assertReleasePins has just checked.
  const revision = row.linkSeq === 1 ? await createExact(authKv, winnerKey(target.agentUid), value) : await replaceWinner(authKv, value);
  await assertReleasePins(reg, prepared, pins, now);
  return revision;
}

async function replaceWinner(kv: KV, value: LinkTarget & Record<string, unknown>): Promise<number> {
  const key = winnerKey(value.agentUid);
  const ours = async () => {
    const found = await entry(kv, key);
    return found && canonicalJson(readJson(found.value)) === canonicalJson(value) ? found.revision : undefined;
  };
  const found = await entry(kv, key);
  if (!found) return refuseLink("has no predecessor winner to replace");
  const done = await ours();
  if (done !== undefined) return done;
  try {
    return await kv.update(key, encode(value), found.revision);
  } catch (error) {
    if (!isCasLoss(error)) throw error;
    return await ours() ?? refuseLink("winner changed during the link");
  }
}

/** The exact journal a bound lifecycle's binding names, with its proof pin checked. */
async function boundJournal(reg: LifecycleRegistry, run: Run): Promise<{ target: LinkTarget; journal: SavedJournal }> {
  const { authKv, space } = registryStores(reg);
  const binding = await entry(authKv, bindingKey(run.lifecycleUid));
  if (!binding) return refuseLink("has no binding for this lifecycle");
  const named = readJson(binding.value);
  if (!named || typeof named !== "object") return refuseLink("has an invalid binding row");
  const target = linkTarget(named as LinkTarget, space);
  if (target.owner !== run.owner || target.actor !== run.actor || target.lifecycleUid !== run.lifecycleUid) {
    return refuseLink("binding names another run");
  }
  const found = await descriptor(authKv, target);
  if (!found) return refuseLink("binding has no journal");
  const journal = await authorizedJournal(authKv, target, found.row.authorization.proofDigest);
  if (journal.row.stage === "reserved" || journal.row.bindingRevision !== binding.revision) {
    return refuseLink("journal is not bound to this binding");
  }
  return { target, journal };
}

/** A completed link for this exact operation, read without pinning the release revisions again. */
async function committedWinner(kv: KV, row: LinkJournal): Promise<number | undefined> {
  const winner = await entry(kv, winnerKey(row.agentUid));
  if (!winner) return undefined;
  const saved = readJson(winner.value) as { operationId?: unknown; lifecycleUid?: unknown };
  if (saved.operationId !== row.operationId) return undefined;
  const key = agentIdentityKey(row.agentUid);
  const identity = await entry(kv, key);
  const record = identity && parseAgentIdentityRecord(key, readJson(identity.value));
  // The winner is written only after its journal is release-prepared, so a snapshot read before
  // a concurrent exact commit may still say "bound".
  if (saved.lifecycleUid !== row.lifecycleUid || !record || record.state !== "active" ||
      record.linkSeq !== row.linkSeq || record.current.lifecycleUid !== row.lifecycleUid) {
    return refuseLink("winner does not describe the exact active link");
  }
  return winner.revision;
}

/** The agent ID and link sequence this lifecycle's binding names, when its exact journal is
 *  committed: the winner is that journal's operation and the identity record names this run. Undefined
 *  when the lifecycle is unbound or its link is not committed; a damaged row throws. */
export async function committedLinkOf(reg: LifecycleRegistry, run: Run): Promise<{ agentUid: string; linkSeq: number } | undefined> {
  const { authKv } = registryStores(reg);
  if (!await entry(authKv, bindingKey(run.lifecycleUid))) return undefined;
  const { journal } = await boundJournal(reg, run);
  return await committedWinner(authKv, journal.row) === undefined ? undefined : { agentUid: journal.row.agentUid, linkSeq: journal.row.linkSeq };
}

/**
 * The agent whose identity record names this lifecycle, with that record's state, found through the
 * lifecycle's binding row. Undefined when the lifecycle has no binding or its agent has no record
 * that names it. The binding is checked as `boundJournal` checks it, but the journal's stage and
 * binding revision are not read: the identity record alone decides whether it names the lifecycle.
 * A damaged binding or record, or a record that names the lifecycle for another owner or actor, throws.
 */
export async function readIdentityNaming(
  reg: LifecycleRegistry, run: Run,
): Promise<{ agentUid: string; state: AgentIdentityRecord["state"] } | undefined> {
  const { authKv, space } = registryStores(reg);
  const binding = await entry(authKv, bindingKey(run.lifecycleUid));
  if (!binding) return undefined;
  const named = readJson(binding.value);
  if (!named || typeof named !== "object" || Array.isArray(named)) return refuseLink("has an invalid binding row");
  const field = (key: string): string => {
    const value: unknown = Reflect.get(named, key);
    return typeof value === "string" ? value : refuseLink("has an invalid binding row");
  };
  const target = linkTarget({
    space: field("space"), agentUid: field("agentUid"), operationId: field("operationId"),
    owner: field("owner"), actor: field("actor"), lifecycleUid: field("lifecycleUid"),
  }, space);
  if (target.owner !== run.owner || target.actor !== run.actor || target.lifecycleUid !== run.lifecycleUid) {
    return refuseLink("binding names another run");
  }
  const key = agentIdentityKey(target.agentUid);
  const identity = await entry(authKv, key);
  if (!identity) return undefined;
  const record = parseAgentIdentityRecord(key, readJson(identity.value));
  if (record.current.lifecycleUid !== run.lifecycleUid) return undefined;
  if (record.owner !== run.owner || record.current.actor !== run.actor) {
    return refuseLink("identity record names this lifecycle for another owner or actor");
  }
  return { agentUid: target.agentUid, state: record.state };
}

type Settlement = AgentLinkRequest["predecessor"];
type AgentLinkWinner = NonNullable<AgentLinkRequest["winner"]>;

/** Settlement of the last committed run, read by the authority for that exact lifecycle. */
async function predecessorSettlement(reg: LifecycleRegistry, record: AgentIdentityRecord): Promise<Settlement> {
  const { current } = record;
  const [head, gate] = await Promise.all([
    readLifecycleHeadForOperation(reg, record.owner, current.actor), observeGate(reg, current.lifecycleUid),
  ]);
  if (!head || !gate) return "unknown";
  const terminal = gate.row.state === "retired" && gate.row.op.kind === "retirement";
  if (head.mapping.lifecycleUid === current.lifecycleUid) {
    if (head.mapping.state === "active" && gate.row.state === "open") return "live";
    return head.mapping.state === "retired" && terminal ? "settled" : "unknown";
  }
  // Activation replaces only a retired head, so a moved head is settled once the gate is terminal.
  return terminal ? "settled" : "unknown";
}

/** The winner row as the decision reads it. A missing row means a predecessor link never finished. */
async function occupyingWinner(kv: KV, agentUid: string): Promise<AgentLinkWinner | null> {
  const found = await entry(kv, winnerKey(agentUid));
  if (!found) return null;
  const row = readJson(found.value) as Record<string, unknown>;
  if (typeof row.operationId !== "string" || typeof row.actor !== "string" || typeof row.lifecycleUid !== "string") {
    return refuseLink("has an invalid winner row");
  }
  return { state: "occupied", operationId: row.operationId, actor: row.actor, lifecycleUid: row.lifecycleUid };
}

/** The identity record a first link writes at `now`. */
function firstIdentity(row: LinkJournal, now: number): AgentIdentityRecord {
  return {
    v: 1, agentUid: row.agentUid, owner: row.owner, state: "active", linkSeq: 1,
    current: { lifecycleUid: row.lifecycleUid, actor: row.actor, linkedAt: now, via: row.authorization.kind }, createdAt: now,
  };
}

/** The record this journal may commit, decided against the observed record and predecessor. */
async function nextIdentity(reg: LifecycleRegistry, row: LinkJournal, observed: { record: AgentIdentityRecord; revision: number } | null,
  now: number): Promise<AgentIdentityRecord> {
  if (!observed) {
    if (row.linkSeq !== 1 || row.expectedIdentityRevision !== 0) return refuseLink("expects an identity record that is absent");
    return firstIdentity(row, now);
  }
  const predecessor = await predecessorSettlement(reg, observed.record);
  const decision = decideAgentLink(observed.record, {
    agentUid: row.agentUid, owner: row.owner, authority: row.authorization.kind, actor: row.actor,
    lifecycleUid: row.lifecycleUid, now, operationId: row.operationId, predecessor,
    // A settled predecessor's winner does not occupy the ID. This operation's bound journal is
    // the pending claim, and the identity CAS below at the journal's revision is its fence.
    winner: predecessor === "settled"
      ? { state: "pending", operationId: row.operationId, actor: row.actor, lifecycleUid: row.lifecycleUid }
      : await occupyingWinner(registryStores(reg).authKv, row.agentUid),
  });
  // The detail names only the caller's own run. Whether the permanent ID is shown is the owner's call.
  const own = { lifecycleUid: row.lifecycleUid };
  if (decision.kind === "conflict") {
    throw new EpEnvelopeError("conflict", "This agent already has a live run.", [{ kind: "ai.cotal.agent-link.live-run", ...own }]);
  }
  if (decision.kind === "unavailable") {
    throw new EpEnvelopeError("unavailable", "This agent has a run whose end is not verified.", [{ kind: "ai.cotal.agent-link.unsettled-run", ...own }]);
  }
  if (decision.kind !== "link" || observed.revision !== row.expectedIdentityRevision || decision.record.linkSeq !== row.linkSeq) {
    return refuseLink("cannot link from the observed identity record");
  }
  return decision.record;
}

/** Write `agentid.<agentUid>` at the journal's expected revision; an exact retry adopts the committed row. */
async function commitIdentity(reg: LifecycleRegistry, row: LinkJournal, now: number): Promise<number> {
  const { authKv } = registryStores(reg);
  const key = agentIdentityKey(row.agentUid);
  const read = async () => {
    const found = await entry(authKv, key);
    return found && { record: parseAgentIdentityRecord(key, readJson(found.value)), revision: found.revision };
  };
  const ours = (seen: Awaited<ReturnType<typeof read>>) => {
    if (seen?.record.current.lifecycleUid !== row.lifecycleUid) return undefined;
    if (seen.record.linkSeq !== row.linkSeq || seen.record.state !== "active" || seen.record.current.actor !== row.actor) {
      return refuseLink("identity names this run at another link");
    }
    return seen.revision;
  };
  const observed = await read();
  const committed = ours(observed);
  if (committed !== undefined) return committed;
  const next = await nextIdentity(reg, row, observed, now);
  try {
    return await authKv.put(key, encode(next), { previousSeq: row.expectedIdentityRevision });
  } catch (error) {
    if (!isCasLoss(error)) throw error;
    return ours(await read()) ?? refuseLink("identity changed during the link");
  }
}

async function currentPins(reg: LifecycleRegistry, row: LinkJournal, identityRevision: number): Promise<ReleasePins> {
  const { authKv } = registryStores(reg);
  const head = await readLifecycleHeadForOperation(reg, row.owner, row.actor);
  const rootId = head?.mapping.state === "active" && head.mapping.lifecycleUid === row.lifecycleUid
    ? head.mapping.currentCredentialId : undefined;
  if (!head || rootId === undefined) return refuseLink("has no stamped root for the exact run");
  const [gate, root] = await Promise.all([observeGate(reg, row.lifecycleUid), entry(authKv, credRowKey(row.lifecycleUid, rootId))]);
  if (!gate || !root) return refuseLink("has no gate or root row for the exact run");
  return releasePins({ rootId, identityRevision, headRevision: head.revision, gateRevision: gate.revision, rootRevision: root.revision });
}

/** Create `agentchain.<agentUid>`. It is never rewritten: a retry is byte-identical, any other content conflicts. */
function createChain(kv: KV, agentUid: string, startChain: AgentChainEntry[]): Promise<number> {
  return createExact(kv, agentChainKey(agentUid), { v: 1, agentUid, startChain });
}

/**
 * Refuse a first link that is not the one its permanent ID reserved, before the commit writes its
 * chain, identity or winner row. The reservation must name this target, `agentid.<agentUid>` must be
 * absent or the row this journal itself wrote (an exact retry), and a link that records no chain
 * finds none at the chain key. A refusal leaves the proof pin, reservation, journal and binding the
 * link already wrote when it was reserved and bound.
 */
async function fenceFirstLink(kv: KV, target: LinkTarget, row: LinkJournal): Promise<void> {
  const identityKey = agentIdentityKey(row.agentUid);
  const [reserved, identity, chain] = await Promise.all([
    entry(kv, `agentlinkreserve.${row.agentUid}`), entry(kv, identityKey),
    row.startChain === undefined ? entry(kv, agentChainKey(row.agentUid)) : undefined,
  ]);
  if (!reserved || canonicalJson(readJson(reserved.value)) !== canonicalJson({ v: 1, ...target })) {
    return refuseLink("is not the link this permanent ID reserved");
  }
  if (identity) {
    let stored: AgentIdentityRecord;
    try { stored = parseAgentIdentityRecord(identityKey, readJson(identity.value)); } catch { return refuseLink("finds an unreadable identity record"); }
    if (canonicalJson(stored) !== canonicalJson(firstIdentity(row, stored.createdAt))) return refuseLink("finds another identity record for this permanent ID");
  }
  if (chain) return refuseLink("records no chain where this permanent ID holds a chain record");
}

/**
 * Commit the bound lifecycle's link after its root is stamped and before any bearer is signed:
 * the chain record of a first link, then the identity record, then the release pins and the winner.
 * A first link is fenced first, so a refused one writes no chain, identity or winner row. Its proof
 * pin, reservation, journal and binding were written before the commit and stay.
 * Each step is create-only or revision-pinned, so a crash between them is finished by an exact
 * retry or refused. The chain goes first, so an identity record never exists without its chain.
 */
export async function commitAgentLinkAtRootMint(reg: LifecycleRegistry, run: Run, now: number): Promise<number> {
  if (!Number.isSafeInteger(now) || now < 1) return refuseLink("requires a valid authority clock");
  const { authKv } = registryStores(reg);
  const { target, journal } = await boundJournal(reg, run);
  const committed = await committedWinner(authKv, journal.row);
  if (committed !== undefined) return committed;
  if (journal.row.linkSeq === 1) await fenceFirstLink(authKv, target, journal.row);
  if (journal.row.startChain !== undefined) await createChain(authKv, journal.row.agentUid, journal.row.startChain);
  const identityRevision = await commitIdentity(reg, journal.row, now);
  // A prepared release keeps its pins; recordAgentLinkWinner refuses unless they still hold.
  const pins = journal.row.stage === "release-prepared" ? journal.row.pins : await currentPins(reg, journal.row, identityRevision);
  return recordAgentLinkWinner(reg, target, journal.row.authorization.proofDigest, pins, now);
}
