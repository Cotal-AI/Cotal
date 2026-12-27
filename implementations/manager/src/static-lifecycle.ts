/**
 * The STATIC §13.1 lifecycle executor: the manager-side adapter that drives the ONE
 * shared core saga (`@cotal-ai/core` lifecycle-saga) over a direct-KV
 * {@link LifecycleStateTransport}, plus the static executor's OWN orchestration — the durable
 * slot mapping (the outer spawn intent + the alias -> (owner, actor, uid) join), the
 * static credential-ledger rows, and the terminal sequence.
 *
 * Three-way split: the key/value GRAMMAR lives in core
 * `lifecycle-state.ts`; the CAS SEQUENCING is the shared core saga this module DELEGATES to
 * (never a hand-ordered local copy); the barrier ORCHESTRATION here is the static executor's
 * own (revoke from the slot's recorded credentialIds, fail-closed broker connection eviction of the
 * holder principals THOSE ROWS name — SPEC 13.1's own target set — that holds the lifecycle
 * terminalizing until a complete scan verifies each gone, then footprint cleanup via the manager's
 * deprovision hooks).
 *
 * The wire AUTHORITY coordinate is the incarnation-unique nkey
 * (`actor`); the ALIAS is routing only, protected by the name-keyed slot row + uid reservation +
 * the manager's freeSlot hold — never by the head CAS alone (the head is principal-keyed).
 */
import {
  DEV_OWNER,
  EpEnvelopeError,
  assertOrdinaryNativeMutation,
  lifecycleBlocked,
  rejectionText,
  type RuntimeReference,
  type LifecycleStateTransport,
  type LifecycleKvEntry,
  type StaticManagedSlotRow,
  type StaticSlotPhase,
  type LifecycleMapping,
  type EpErrorDetail,
  type CredentialLedgerRow,
  staticSlotKey,
  parseStaticSlotRow,
  credRowKey,
  parseLedgerRow,
  SOURCE_ROOT,
  RECORD_KINDS,
  recordSpecKey,
  runActivationSagaAtUid,
  kvLifecycleTransport,
  resumeActivationSaga,
  gateObserve,
  gateFreeze,
  gateRetire,
  headCandidate,
  headBeginRetirement,
  headCompleteRetirement,
  type EvictionResult,
  STATIC_SLOT_PREFIX,
  walkKvLatest,
} from "@cotal-ai/core";
import type { KV } from "@nats-io/kv";
import { PermissionViolationError, RequestError, TimeoutError } from "@nats-io/transport-node";

const enc = new TextEncoder();

interface StaticLifecycleAuditSpec {
  v: 1; principal: string; alias: string; lifecycleUid: string;
  managerInstance: string; managerProcessUid: string; retirementOpId: string;
  broker: Pick<EvictionResult, "kicked" | "remaining" | "scanComplete" | "verifiedGone">;
  timestamp: string;
}

/** `inspect` miss detail for a durable static slot. Slot and lifecycle head are separate records,
 * read in that order, so this shape carries both revisions and states explicitly rather than
 * presenting a torn pair as one snapshot. The issuance gate is deliberately excluded: the
 * retirement op needed for this diagnosis is already on the head, and a third record would add
 * another non-atomic edge without changing the per-name verdict. */
export const STATIC_SLOT_OBSERVATION_DETAIL = "ai.cotal.manager.static-slot-observation";
export interface StaticSlotObservationDetail extends EpErrorDetail {
  kind: typeof STATIC_SLOT_OBSERVATION_DETAIL;
  name: string;
  owner: string;
  actor: string;
  slotLifecycleUid: string;
  slotPhase: StaticSlotPhase;
  cleanupComplete?: boolean;
  slotRevision: number;
  headState?: LifecycleMapping["state"];
  headOp?: NonNullable<LifecycleMapping["op"]>;
  headLifecycleUid?: string;
  headRevision?: number;
  readOrder: ["slot", "head"];
  consistency: "ordered-not-atomic";
  /** Present only when the slot row names a different manager instance as its owner: the name
   *  belongs to that sibling, so the miss is neither absence nor this manager's contradiction. */
  ownerInstanceId?: string;
}

/** Stable string projection for callers that render only `error.message`. The structured detail is
 * still authoritative; this suffix prevents the shipped CLI path from hiding its fields. */
export function renderStaticSlotObservation(detail: StaticSlotObservationDetail): string {
  const head = detail.headState === undefined
    ? "head=absent"
    : `headState=${detail.headState} headUid=${detail.headLifecycleUid} headRevision=${detail.headRevision}${detail.headOp ? ` headOp=${detail.headOp.kind}:${detail.headOp.opId}` : ""}`;
  return `[static-slot slotPhase=${detail.slotPhase} slotUid=${detail.slotLifecycleUid} cleanupComplete=${detail.cleanupComplete === undefined ? "unknown" : String(detail.cleanupComplete)} slotRevision=${detail.slotRevision} ${head} readOrder=slot,head consistency=${detail.consistency}]`;
}

export const STATIC_SLOT_READ_FAILED_DETAIL = "ai.cotal.manager.static-slot-read-failed";
export class StaticSlotReadError extends Error {
  constructor(readonly record: "slot" | "head", cause: unknown) {
    super((cause as Error).message);
    this.name = "StaticSlotReadError";
  }
}
const STATIC_SLOT_READ_TIMEOUT_MS = 2_000;

function boundedStaticRead<T>(record: "slot" | "head", read: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${record} read timed out after ${STATIC_SLOT_READ_TIMEOUT_MS}ms`)), STATIC_SLOT_READ_TIMEOUT_MS);
  });
  return Promise.race([read.finally(() => clearTimeout(timer)), timeout])
    .catch((error) => { throw new StaticSlotReadError(record, error); });
}

/** Build the `StaticSlotObservationDetail` projection from an already-read slot row and its
 * optional already-read lifecycle head. Shared by the single-alias `observeStaticSlot` and the
 * multi-row `listStaticSlotObservations` enumeration, so the two never drift on which fields the
 * head contributes. */
function projectStaticSlotObservation(
  slot: { row: StaticManagedSlotRow; revision: number },
  head: { mapping: LifecycleMapping; revision: number } | undefined,
): StaticSlotObservationDetail {
  return {
    kind: STATIC_SLOT_OBSERVATION_DETAIL,
    name: slot.row.alias,
    owner: slot.row.owner,
    actor: slot.row.actor,
    slotLifecycleUid: slot.row.lifecycleUid,
    slotPhase: slot.row.phase,
    ...(slot.row.cleanupComplete !== undefined ? { cleanupComplete: slot.row.cleanupComplete } : {}),
    slotRevision: slot.revision,
    ...(head !== undefined ? {
      headState: head.mapping.state,
      ...(head.mapping.op !== undefined ? { headOp: head.mapping.op } : {}),
      headLifecycleUid: head.mapping.lifecycleUid,
      headRevision: head.revision,
    } : {}),
    readOrder: ["slot", "head"],
    consistency: "ordered-not-atomic",
  };
}

/** Whether a durable static slot row belongs to a sibling manager instance. A legacy row with no
 *  `ownerInstanceId` predates multi-manager ownership and counts as this instance's. Every reader
 *  that decides ownership calls this one rule, because the boot sweep terminalizes the rows it
 *  believes are its own and `inspect`, `slots` and reconcile must agree with it. */
export function ownedBySibling(row: StaticManagedSlotRow, managerInstanceId: string): boolean {
  return row.ownerInstanceId !== undefined && row.ownerInstanceId !== managerInstanceId;
}

/** Point-read one durable slot, then its principal-keyed lifecycle head. Absence is returned only
 * after the slot read itself succeeded; callers must surface a store failure rather than converting
 * an unknown observation into `not-found`, which is the ambiguity this projection removes. */
export async function observeStaticSlot(
  recordsKv: KV,
  owner: string,
  alias: string,
  managerInstanceId: string,
): Promise<StaticSlotObservationDetail | undefined> {
  const t = staticLifecycleTransport(recordsKv, recordsKv);
  const slot = await boundedStaticRead("slot", readStaticSlot(t, owner, alias));
  if (slot === undefined) return undefined;
  // `inspect` remains an instance-local reader: a sibling manager's durable row never becomes this
  // manager's own contradiction. A nonretired one still says the name belongs elsewhere, so it is
  // returned labelled with its owner instead of collapsing into a `not-found` that a caller cannot
  // tell from absence (#443).
  const sibling = ownedBySibling(slot.row, managerInstanceId) ? slot.row.ownerInstanceId : undefined;
  if (sibling !== undefined && slot.row.phase === "retired") return undefined;
  const head = await boundedStaticRead("head", headCandidate(t, slot.row.owner, slot.row.actor));
  return { ...projectStaticSlotObservation(slot, head), ...(sibling !== undefined ? { ownerInstanceId: sibling } : {}) };
}

/** Observe this manager's durable static slots, excluding retired rows by default. An explicit
 * bounded name query point-reads only those slots; includeRetired exposes the native terminal
 * and cleanup facts, not a conclusion drawn from a missing live-map entry. Each slot/head pair
 * remains an ordered, non-atomic read. Sibling-owned rows never become this manager's evidence. */
export async function listStaticSlotObservations(
  recordsKv: KV,
  owner: string,
  managerInstanceId: string,
  options: { names?: readonly string[]; includeRetired?: boolean } = {},
): Promise<StaticSlotObservationDetail[]> {
  const t = staticLifecycleTransport(recordsKv, recordsKv);
  const names = options.names;
  if (names !== undefined && (!names.length || names.length > 100 || new Set(names).size !== names.length)) throw new Error("slot queries require one to 100 distinct aliases");
  const requested = names?.slice();
  const slots = requested === undefined ? await walkStaticSlots(recordsKv, owner) : await (async () => {
    const rows: Array<{ row: StaticManagedSlotRow; revision: number }> = [];
    for (const name of requested) {
      const slot = await boundedStaticRead("slot", readStaticSlot(t, owner, name));
      if (slot) rows.push(slot);
    }
    return rows;
  })();
  const survivors = slots.filter(({ row }) => !ownedBySibling(row, managerInstanceId) && (options.includeRetired === true || row.phase !== "retired"));
  const out: StaticSlotObservationDetail[] = [];
  for (const slot of survivors) {
    const head = await boundedStaticRead("head", headCandidate(t, slot.row.owner, slot.row.actor));
    out.push(projectStaticSlotObservation(slot, head));
  }
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}


function sameAudit(a: StaticLifecycleAuditSpec, b: StaticLifecycleAuditSpec): boolean {
  return a.v === b.v && a.principal === b.principal && a.alias === b.alias && a.lifecycleUid === b.lifecycleUid &&
    a.managerInstance === b.managerInstance && a.retirementOpId === b.retirementOpId;
}

/** The terminal barrier's verified-eviction step, over the SPEC'S TARGET SET.
 *
 *  SPEC 13.1 scopes it exactly: "cluster-verified eviction of every revoked credential's live
 *  connections", by the `holderPrincipal` "(from its ledger row)". `holders` is that set, returned
 *  by the B1 revoke above.
 *
 *  An EMPTY set is not a skipped eviction — it is the required eviction of nothing. A lifecycle
 *  whose ledger released no credential (a durable slot row whose spawn never reached its mint: a
 *  crashed provision, a pre-3b-2 legacy row, an orphan reconciled at boot) has no `holderPrincipal`
 *  anywhere, and its incarnation-unique actor nkey never authenticated to the broker at
 *  all, so no connection can exist under it for an oracle to find. Demanding the liveness oracle
 *  there asks it to prove the absence of a principal that was never issued.
 *
 *  Where the set is NON-empty the barrier is unchanged and fail-closed: every holder is
 *  verify-evicted or the lifecycle stays `terminalizing` and the alias stays held. No fallback arm,
 *  no degraded mode, no skip. */
async function evictAndAudit(
  t: LifecycleStateTransport,
  args: { owner: string; alias: string; actor: string; lifecycleUid: string; opId: string; managerInstance: string; managerProcessUid: string },
  holders: readonly string[],
  evict: (principal: string) => Promise<EvictionResult>,
  log: (line: string) => void,
): Promise<void> {
  if (holders.length === 0) {
    log(`no credential-ledger row was ever released under uid ${args.lifecycleUid}; the barrier's eviction set is empty (SPEC 13.1)`);
    return;
  }
  // Every static ledger row of one lifecycle carries that incarnation's own principal (the mint
  // sites record exactly `principalKey(DEV_OWNER, actor)`), so the set is a singleton and the audit
  // record below is one row per lifecycle. A second holder means the ledger disagrees with the
  // incarnation it is keyed under: refuse rather than evict some of a set we cannot audit.
  if (holders.length > 1)
    throw new EpEnvelopeError("internal", `the ledger rows of uid ${args.lifecycleUid} name ${holders.length} holder principals (${holders.join(", ")}); a static lifecycle has exactly one (SPEC 13.1)`);
  const principal = holders[0]!;
  const result = await evict(principal);
  if (!result.verifiedGone || !result.scanComplete || result.remaining !== 0)
    throw new EpEnvelopeError("unavailable", `static retirement could not verify-evict ${principal}; the lifecycle remains terminalizing and the alias stays held (SPEC 13.1)`);
  const key = recordSpecKey(RECORD_KINDS.lifecycle, [args.owner, args.actor, args.lifecycleUid]);
  const spec: StaticLifecycleAuditSpec = {
    v: 1, principal, alias: args.alias, lifecycleUid: args.lifecycleUid, managerInstance: args.managerInstance,
    managerProcessUid: args.managerProcessUid, retirementOpId: args.opId,
    broker: { kicked: result.kicked, remaining: result.remaining, scanComplete: result.scanComplete, verifiedGone: result.verifiedGone },
    timestamp: new Date().toISOString(),
  };
  try { await t.createRecord(key, spec); }
  catch (e) {
    if (!(e instanceof EpEnvelopeError) || e.code !== "conflict") throw e;
    const existing = await t.getRecord(key);
    if (!existing || existing.operation !== "PUT") throw new EpEnvelopeError("failed-precondition", `lifecycle audit ${key} conflict is unreadable`);
    let value: unknown;
    try { value = JSON.parse(new TextDecoder().decode(existing.value)); }
    catch { throw new EpEnvelopeError("failed-precondition", `lifecycle audit ${key} conflict is malformed`); }
    if (!sameAudit(value as StaticLifecycleAuditSpec, spec)) throw new EpEnvelopeError("already-exists", `lifecycle audit ${key} records different evidence`);
    // The first attempt's record stands. A retry can run in a later manager process, or after an
    // earlier attempt already kicked the connections, so the process uid, broker counts and timestamp
    // describe only the attempt that wrote the record; the retirement op identifies the retirement.
  }
}

/** The direct-KV transport over the two authority stores, bound per lifecycle OPERATION on an
 *  ephemeral, key-pinned `lifecycle-executor` connection (the manager mints it; see
 *  `withLifecycleExecutor`). Mirrors the auth implementation's sealed `transportOf` — a
 *  transport carries no sequencing decisions of its own. */
export function staticLifecycleTransport(recordsKv: KV, authKv: KV): LifecycleStateTransport {
  return kvLifecycleTransport(recordsKv, authKv);
}

function slotOf(key: string, entry: LifecycleKvEntry): { row: StaticManagedSlotRow; revision: number } {
  if (entry.operation !== "PUT")
    throw new EpEnvelopeError("failed-precondition", `the static slot row ${key} carries a ${entry.operation} marker; a slot row is never deleted (corruption, not absence)`);
  return { row: parseStaticSlotRow(entry.value, key), revision: entry.revision };
}

/** Read one slot row (DEL/PURGE marker = corruption, never absence — supervision state is
 *  CASed over, never deleted). */
export async function readStaticSlot(
  t: LifecycleStateTransport,
  owner: string,
  alias: string,
): Promise<{ row: StaticManagedSlotRow; revision: number } | undefined> {
  const key = staticSlotKey(owner, alias);
  const entry = await t.getRecord(key);
  return entry ? slotOf(key, entry) : undefined;
}

/** Read every slot row of `owner` in one walk of its `STATIC_SLOT_PREFIX` key range. The walk keeps
 *  markers, because a reader that skipped one would report a corrupt row as absent where
 *  {@link readStaticSlot} refuses it. It reads over `STREAM.MSG.GET`, the verb every point read
 *  already holds: `.keys()` would bind an ephemeral ordered CONSUMER, which the goal-writer's
 *  standing connection is deliberately denied on the records stream (SPEC 13.9 site 3 /
 *  nats-server#8274: a CONSUMER.CREATE body is not subject-ACL confinable, so a durable minted
 *  there would outlive the connection). */
export async function walkStaticSlots(recordsKv: KV, owner: string): Promise<{ row: StaticManagedSlotRow; revision: number }[]> {
  return (await walkKvLatest(recordsKv, `${STATIC_SLOT_PREFIX}.${owner}.>`)).map((e) => slotOf(e.key, e));
}

/** Persist the durable OUTER spawn intent — phase `provisioning`, written BEFORE the head
 *  activation so a crash between them leaves a discoverable coordinate (the boot sweep or the
 *  next same-alias spawn re-drives it). Create-only for a virgin alias; a CAS over the RETIRED
 *  predecessor row for a reused alias; anything else is a live/terminalizing/crashed slot and
 *  REFUSES loudly (the caller resolves it first — resume or terminal, never silent adoption). */
export async function writeStaticSlotIntent(
  t: LifecycleStateTransport,
  row: Omit<StaticManagedSlotRow, "phase" | "credentialIds">,
): Promise<{ revision: number }> {
  const key = staticSlotKey(row.owner, row.alias);
  const intent: StaticManagedSlotRow = { ...row, phase: "provisioning", credentialIds: [] };
  const existing = await readStaticSlot(t, row.owner, row.alias);
  if (existing === undefined) return { revision: await t.createRecord(key, intent) };
  if (existing.row.phase !== "retired")
    throw new EpEnvelopeError(
      "failed-precondition",
      `the static slot for "${row.owner}/${row.alias}" is ${existing.row.phase} at uid ${existing.row.lifecycleUid}; a new spawn intent may only replace a RETIRED slot - resolve the standing slot first (resume its provisioning or drive its terminal)`,
    );
  return { revision: await t.updateRecord(key, intent, existing.revision) };
}

/** CAS a slot row to a new phase/content at its observed revision. */
export async function casStaticSlot(
  t: LifecycleStateTransport,
  row: StaticManagedSlotRow,
  revision: number,
): Promise<number> {
  return t.updateRecord(staticSlotKey(row.owner, row.alias), row, revision);
}

/** Whether a write ended without an answer, so it may have been stored: its time ran out or the connection closed.
 *  Any other error is the broker's refusal, or a write that was never sent. */
const unanswered = (e: unknown): boolean => e instanceof TimeoutError || (e instanceof RequestError && !(e.cause instanceof PermissionViolationError));

/** The slot of a start does not hold that start's intent, so the start may not take it. */
class StaticSlotRefused extends Error {}

/** Give the slot of a launched agent to its lifecycle (`provisioning` to `active`). `run` runs one attempt over a
 *  connection of its own. An attempt that ended without an answer may have been written, so one more reads the slot again,
 *  and an active slot is that write when this call sent it without an answer, and lifecycle and runtime match. */
export async function takeStaticSlot(
  run: (take: (t: LifecycleStateTransport) => Promise<void>) => Promise<void>,
  alias: string,
  lifecycleUid: string,
  runtime: RuntimeReference | undefined,
): Promise<void> {
  let sent: StaticManagedSlotRow | undefined;
  const take = async (t: LifecycleStateTransport): Promise<void> => {
    const slot = await readStaticSlot(t, DEV_OWNER, alias), held = slot?.row.runtime;
    if (sent && slot?.row.lifecycleUid === lifecycleUid && slot.row.phase === "active" && held?.kind === sent.runtime?.kind && held?.id === sent.runtime?.id) return;
    if (slot === undefined || slot.row.lifecycleUid !== lifecycleUid || slot.row.phase !== "provisioning")
      throw new StaticSlotRefused(`the static slot for "${alias}" is ${slot === undefined ? "absent" : `${slot.row.phase} at uid ${slot.row.lifecycleUid}`}, not this spawn's provisioning intent; refusing to take the slot`);
    // The custody reference rides the SAME CAS as activation: a crash after this write leaves
    // an active slot a successor can reap by reference, never a live seat nobody addresses.
    sent = { ...slot.row, phase: "active", ...(runtime ? { runtime } : {}) };
    try {
      await casStaticSlot(t, sent, slot.revision);
    } catch (e) {
      if (!unanswered(e)) sent = undefined;
      throw e;
    }
  };
  try {
    await run(take);
  } catch (e) {
    if (e instanceof StaticSlotRefused) throw e;
    console.error(`! ${alias}: the broker did not confirm its slot, which is tried once more (lifecycle ${lifecycleUid}): ${rejectionText(e)}`);
    await run(take);
  }
}

/** Record a credentialId on the slot BEFORE its ledger row is appended and BEFORE the cred is
 *  minted (the crash-safe order: slot record -> ledger row -> mint/write; a credential never
 *  exists without its id recorded and its row appended first). */
export async function recordSlotCredential(
  t: LifecycleStateTransport,
  owner: string,
  alias: string,
  lifecycleUid: string,
  credentialId: string,
): Promise<void> {
  const slot = await readStaticSlot(t, owner, alias);
  if (slot === undefined || slot.row.lifecycleUid !== lifecycleUid)
    throw new EpEnvelopeError("failed-precondition", `the static slot for "${owner}/${alias}" ${slot === undefined ? "does not exist" : `is at uid ${slot.row.lifecycleUid}`}, not uid ${lifecycleUid}; a credential is recorded only on its own incarnation's slot`);
  if (slot.row.phase === "terminalizing" || slot.row.phase === "retired")
    throw new EpEnvelopeError("failed-precondition", `the static slot for "${owner}/${alias}" is ${slot.row.phase}; no credential is minted after terminalizing`);
  if (slot.row.credentialIds.includes(credentialId)) return; // crash-resume idempotence
  await casStaticSlot(t, { ...slot.row, credentialIds: [...slot.row.credentialIds, credentialId] }, slot.revision);
}

/** Append this incarnation's credential-ledger row (`cred.<uid>.<credId>`, state `active`,
 *  lineage `root` — the manager's seed IS the root authority in static mode). Create-only;
 *  an existing SAME row is crash-resume idempotence, anything else refuses. */
export async function appendStaticCredentialRow(
  t: LifecycleStateTransport,
  args: { lifecycleUid: string; credentialId: string; holderPrincipal: string; exp: number },
): Promise<void> {
  await assertOrdinaryNativeMutation(t, { lifecycleUid: args.lifecycleUid });
  const key = credRowKey(args.lifecycleUid, args.credentialId);
  const row: CredentialLedgerRow = {
    credentialId: args.credentialId,
    holderPrincipal: args.holderPrincipal,
    lifecycleUid: args.lifecycleUid,
    sourceChain: [SOURCE_ROOT],
    state: "active",
    exp: args.exp,
  };
  const existing = await t.getAuth(key);
  if (existing !== undefined) {
    if (existing.operation !== "PUT")
      throw new EpEnvelopeError("failed-precondition", `the ledger row ${key} carries a ${existing.operation} marker; a ledger row is never deleted (SPEC 13.12)`);
    const cur = parseLedgerRow(existing.value, key);
    if (cur.holderPrincipal === args.holderPrincipal && cur.state === "active") return; // our own crash-resume
    throw new EpEnvelopeError("already-exists", `the ledger row ${key} already exists (holder ${cur.holderPrincipal}, state ${cur.state}); a credentialId is never re-issued (SPEC 13.1)`);
  }
  await t.putAuth(key, enc.encode(JSON.stringify(row)), 0);
}

/** The static terminal's B1 revoke: CAS every recorded row `active -> revoked`. Enumeration is
 *  the SLOT's recorded credentialIds (recorded before every mint), never a store listing. An
 *  ABSENT row is the legitimate crash window (id recorded, mint never reached) — no credential
 *  exists for it, logged and skipped; a revoked row is idempotence.
 *
 *  RETURNS the barrier's eviction TARGET SET: the distinct `holderPrincipal` of every ledger row
 *  this revoke COVERED — the rows it just CASed AND the already-`revoked` rows a resume walked
 *  over, because a crash between revoke and eviction must never leave a revoked credential's
 *  connection live. An absent row contributes nothing: no credential exists for it. */
export async function revokeStaticCredentialRows(
  t: LifecycleStateTransport,
  lifecycleUid: string,
  credentialIds: readonly string[],
  log: (line: string) => void,
): Promise<string[]> {
  await assertOrdinaryNativeMutation(t, { lifecycleUid });
  const holders = new Set<string>();
  for (const id of credentialIds) {
    const key = credRowKey(lifecycleUid, id);
    const entry = await t.getAuth(key);
    if (entry === undefined) {
      log(`ledger row ${key} absent at revoke: the id was recorded but its mint never completed (crash window); no credential exists for it`);
      continue;
    }
    if (entry.operation !== "PUT")
      throw new EpEnvelopeError("failed-precondition", `the ledger row ${key} carries a ${entry.operation} marker; a ledger row is never deleted (SPEC 13.12)`);
    const row = parseLedgerRow(entry.value, key);
    holders.add(row.holderPrincipal);
    if (row.state === "revoked") continue;
    await t.putAuth(key, enc.encode(JSON.stringify({ ...row, state: "revoked" })), entry.revision);
  }
  return [...holders].sort();
}

/** The static ACTIVATION: the durable outer spawn intent FIRST (phase `provisioning`),
 *  then the SHARED core activation saga at the spawn's uid (reserve -> gate frozen -> head CAS
 *  -> reopen LAST). Returns the slot revision the spawn path later CASes to `active` once the
 *  managed row owns the slot. */
export async function activateStaticLifecycle(
  t: LifecycleStateTransport,
  args: { owner: string; alias: string; actor: string; lifecycleUid: string; managerInstance: string; ownerInstanceId: string; runtime?: StaticManagedSlotRow["runtime"] },
): Promise<{ slotRevision: number }> {
  await assertOrdinaryNativeMutation(t, args);
  const { revision } = await writeStaticSlotIntent(t, {
    owner: args.owner,
    alias: args.alias,
    actor: args.actor,
    lifecycleUid: args.lifecycleUid,
    managerInstance: args.managerInstance,
    ownerInstanceId: args.ownerInstanceId,
    // The custody reference is RESERVED before the seat processes exist, so it rides the very
    // first durable row this spawn writes. A crash between the launch and the activation CAS then
    // leaves a provisioning row that still addresses the live seat, and the successor's terminal
    // reaps it instead of retiring over a process nobody can name.
    ...(args.runtime ? { runtime: args.runtime } : {}),
  });
  await runActivationSagaAtUid(t, { owner: args.owner, actor: args.actor, lifecycleUid: args.lifecycleUid, managerInstance: args.managerInstance });
  return { slotRevision: revision };
}

/** Run the terminal's footprint cleanup AT MOST ONCE across resumes, and record that it finished
 *  DURABLY on the `terminalizing` slot BEFORE the caller's final CAS to `retired`.
 *
 *  This is the marker #1274 asks for. A row observed at `terminalizing` was previously consistent
 *  with three worlds — cleanup not started, cleanup in flight, or cleanup COMPLETED with the process
 *  dead before the `retired` CAS — with one remedy (re-run cleanup, the only total option) that could
 *  never assert cleanup was already done. `cleanupComplete` on the row splits world 3 off: a resume
 *  that reads it SKIPS the re-run.
 *
 *  Total, and it moves no ambiguity it cannot recover. The new durable point is AFTER cleanup and
 *  BEFORE the marker CAS; a crash there re-enters here, reads `cleanupComplete` unset, and re-runs the
 *  idempotent cleanup — the same total default as before, so worlds 1 and 2 stay merged (they share
 *  that remedy) rather than the marker pretending to separate them. A crash AFTER the marker CAS but
 *  before `retired` re-enters here, reads `cleanupComplete` set, skips cleanup, and the caller finishes
 *  the `retired` CAS. No new unrecoverable state.
 *
 *  Returns the slot revision the marker CAS produced (or the observed revision when the marker was
 *  already set), so a caller that CASes `retired` from a held revision advances off the right one. */
async function cleanupStaticSlotOnce(
  t: LifecycleStateTransport,
  args: { owner: string; alias: string; lifecycleUid: string },
  cleanup: () => Promise<void>,
  log: (line: string) => void,
): Promise<{ revision: number }> {
  const slot = await readStaticSlot(t, args.owner, args.alias);
  if (slot === undefined || slot.row.lifecycleUid !== args.lifecycleUid)
    throw new EpEnvelopeError("internal", `the static slot for "${args.owner}/${args.alias}" ${slot === undefined ? "vanished" : `moved to uid ${slot.row.lifecycleUid}`} mid-terminal; a slot row is never deleted and a terminal never crosses incarnations`);
  if (slot.row.cleanupComplete === true) {
    log(`footprint cleanup already recorded complete for uid ${args.lifecycleUid}; skipping the re-run (#1274 marker)`);
    return { revision: slot.revision };
  }
  await cleanup();
  const revision = await casStaticSlot(t, { ...slot.row, cleanupComplete: true }, slot.revision);
  return { revision };
}

/** The static TERMINAL, in this order: freeze-under-the-retirement-op -> head
 *  `active -> retiring` -> B1 ledger revoke -> broker connection eviction -> cleanup (the injected
 *  footprint teardown; on a normal stop the manager separately proves runtime exit) -> gate
 *  `frozen -> retired` -> head `retiring -> retired` LAST -> slot `retired` (the alias frees).
 *  Every gate/head step DELEGATES to the shared core saga; recovery recognizes a SAME-OP
 *  terminal gate and finishes the head (a lost ack otherwise wedges the alias).
 *
 *  Total over partial durable state: an alias whose activation never reached the saga (slot
 *  `provisioning`, no gate) terminalizes by slot alone; a crashed activation frozen by its own
 *  activation op is terminalized THROUGH that op (gateRetire is op-pinned) — the exact-op static
 *  retirement. */
export async function runStaticTerminal(
  t: LifecycleStateTransport,
  args: { owner: string; alias: string; actor: string; lifecycleUid: string; opId: string; managerInstance: string; managerProcessUid: string },
  hooks: { cleanup: () => Promise<void>; evict: (holderPrincipal: string) => Promise<EvictionResult>; log: (line: string) => void },
): Promise<"retired"> {
  await assertOrdinaryNativeMutation(t, args);
  const slot = await readStaticSlot(t, args.owner, args.alias);
  if (slot === undefined)
    throw new EpEnvelopeError("failed-precondition", `no static slot exists for "${args.owner}/${args.alias}"; nothing to terminalize`);
  if (slot.row.lifecycleUid !== args.lifecycleUid)
    throw new EpEnvelopeError("failed-precondition", `the static slot for "${args.owner}/${args.alias}" is at uid ${slot.row.lifecycleUid}, not ${args.lifecycleUid}; a terminal never addresses another incarnation (SPEC 13.1)`);
  if (slot.row.phase === "retired") return "retired"; // completed terminal, idempotent
  // Latch the DURABLE terminal intent first: after this CAS the slot can never mint again
  // (recordSlotCredential refuses terminalizing), the exact window the renewal gate needs. Every
  // final `retired` CAS below re-reads the slot (or takes the marker CAS's revision), so this latch
  // needs no return.
  if (slot.row.phase !== "terminalizing")
    await casStaticSlot(t, { ...slot.row, phase: "terminalizing" }, slot.revision);
  const gate = await gateObserve(t, args.lifecycleUid);
  if (gate === undefined) {
    // Crash before the saga's first durable write (or before gate creation): only the intent
    // (and possibly the burned uid reservation) exists. No head to retire; settle the slot.
    const head = await headCandidate(t, args.owner, args.actor);
    if (head !== undefined && head.mapping.lifecycleUid === args.lifecycleUid)
      throw new EpEnvelopeError("internal", `the head for "${args.owner}/${args.actor}" names uid ${args.lifecycleUid} but its gate does not exist; an active head without a gate is corruption (SPEC 13.1)`);
    const preGateHolders = await revokeStaticCredentialRows(t, args.lifecycleUid, slot.row.credentialIds, hooks.log);
    await evictAndAudit(t, args, preGateHolders, hooks.evict, hooks.log);
    await cleanupStaticSlotOnce(t, args, hooks.cleanup, hooks.log);
    const cur = await readStaticSlot(t, args.owner, args.alias);
    if (cur !== undefined && cur.row.lifecycleUid === args.lifecycleUid && cur.row.phase !== "retired")
      await casStaticSlot(t, { ...cur.row, phase: "retired" }, cur.revision);
    return "retired";
  }
  if (gate.row.state === "frozen" && gate.row.op.kind === "activation") {
    // A crashed ACTIVATION. Two durable shapes, decided by the head (§13.1: the saga writes the
    // head BEFORE its reopen):
    const head = await headCandidate(t, args.owner, args.actor);
    if (head !== undefined && head.mapping.state === "active" && head.mapping.lifecycleUid === args.lifecycleUid) {
      // The head won; only the reopen is missing. FINISH the activation under ITS OWN op (the
      // shared resume), then retire the now-live lifecycle normally below.
      await resumeActivationSaga(t, { owner: args.owner, actor: args.actor, lifecycleUid: args.lifecycleUid, opId: gate.row.op.opId });
    } else {
      // The head never won: burn the uid THROUGH the activation's own op (op-pinned exact-op
      // static retirement), then settle the slot — there is no head to retire.
      await gateRetire(t, { lifecycleUid: args.lifecycleUid, revision: gate.revision, opId: gate.row.op.opId });
      const lostHeadHolders = await revokeStaticCredentialRows(t, args.lifecycleUid, slot.row.credentialIds, hooks.log);
      await evictAndAudit(t, args, lostHeadHolders, hooks.evict, hooks.log);
      await cleanupStaticSlotOnce(t, args, hooks.cleanup, hooks.log);
      const cur = await readStaticSlot(t, args.owner, args.alias);
      if (cur !== undefined && cur.row.lifecycleUid === args.lifecycleUid && cur.row.phase !== "retired")
        await casStaticSlot(t, { ...cur.row, phase: "retired" }, cur.revision);
      return "retired";
    }
  } else if (gate.row.state === "frozen" && gate.row.op.kind !== "retirement") {
    throw lifecycleBlocked("failed-precondition", `the issuance gate for ${args.lifecycleUid} is frozen by a ${gate.row.op.kind} (op ${gate.row.op.opId}); a foreign barrier is in flight - refuse (SPEC 13.1)`, {
      blockedOp: gate.row.op.kind,
      gateState: "frozen",
      opId: gate.row.op.opId,
      remedy: gate.row.op.kind === "registration" ? "cotal reconcile-gate" : "retry",
    });
  } else if (gate.row.state === "frozen" && gate.row.op.opId !== args.opId) {
    throw lifecycleBlocked("failed-precondition", `the issuance gate for ${args.lifecycleUid} is frozen by retirement op ${gate.row.op.opId}, not ${args.opId}; one retirement at a time (SPEC 13.1)`, {
      blockedOp: "retirement",
      gateState: "frozen",
      opId: gate.row.op.opId,
      remedy: "retry",
    });
  }
  // Freeze under OUR retirement op if the gate is open (fresh terminal, or the just-finished
  // activation resume). A gate frozen by our op (crash-resume) or already terminal (same-op
  // recovery, verified below) passes through.
  const gAfter = await gateObserve(t, args.lifecycleUid);
  if (gAfter === undefined)
    throw new EpEnvelopeError("internal", `the issuance gate for ${args.lifecycleUid} vanished mid-terminal; a gate is never deleted (SPEC 13.12)`);
  if (gAfter.row.state === "open")
    await gateFreeze(t, { lifecycleUid: args.lifecycleUid, revision: gAfter.revision, op: { opId: args.opId, kind: "retirement" } });
  // Head containment: `active -> retiring` under our op (idempotent for our own crash-resume;
  // a foreign uid or a foreign retiring op refuses inside the shared step).
  const headNow = await headCandidate(t, args.owner, args.actor);
  if (headNow === undefined)
    throw new EpEnvelopeError("internal", `the head for "${args.owner}/${args.actor}" is absent while its gate exists past activation; corruption (SPEC 13.1)`);
  if (headNow.mapping.lifecycleUid !== args.lifecycleUid)
    throw new EpEnvelopeError("failed-precondition", `the head for "${args.owner}/${args.actor}" names uid ${headNow.mapping.lifecycleUid}, not ${args.lifecycleUid}; foreign movement - refuse (SPEC 13.1)`);
  if (headNow.mapping.state !== "retired")
    await headBeginRetirement(t, { owner: args.owner, actor: args.actor, lifecycleUid: args.lifecycleUid, opId: args.opId });
  const holders = await revokeStaticCredentialRows(t, args.lifecycleUid, slot.row.credentialIds, hooks.log);
  // A crash may leave the prior seat process alive after its manager disappeared. Deny-new is
  // durable above; verify the predecessor principal has no live broker connections before cleanup,
  // then before retiring the gate/head and freeing the alias. This does not reap the OS process.
  // Failure leaves the lifecycle terminalizing, so a successor never gains simultaneous broker rails.
  // The set is the ledger's, not a synthesized alias principal (`evictAndAudit`): a lifecycle that
  // released no credential has no seat to contain, and this narration would be a claim about a
  // principal that never existed.
  for (const principal of holders) hooks.log(`verify-evicting orphan seat principal ${principal} before lifecycle cleanup`);
  await evictAndAudit(t, args, holders, hooks.evict, hooks.log);
  for (const principal of holders) hooks.log(`verified orphan seat principal gone: ${principal}`);
  await cleanupStaticSlotOnce(t, args, hooks.cleanup, hooks.log);
  // The terminal tail, in the (b2) order: gate frozen->retired FIRST (retains the opId, the
  // recovery coordinate), head retiring->retired LAST (drops the op; the alias frees only now).
  // gateRetire is called UNCONDITIONALLY: on a frozen gate it terminalizes; on an already-retired
  // gate it is SAME-OP idempotent and refuses a foreign terminal (the op-pin is the verification).
  const gNow = await gateObserve(t, args.lifecycleUid);
  if (gNow === undefined)
    throw new EpEnvelopeError("internal", `the issuance gate for ${args.lifecycleUid} vanished mid-terminal; a gate is never deleted (SPEC 13.12)`);
  await gateRetire(t, { lifecycleUid: args.lifecycleUid, revision: gNow.revision, opId: args.opId });
  const head = await headCandidate(t, args.owner, args.actor);
  if (head !== undefined && head.mapping.lifecycleUid === args.lifecycleUid && head.mapping.state !== "retired")
    await headCompleteRetirement(t, { owner: args.owner, actor: args.actor, lifecycleUid: args.lifecycleUid, opId: args.opId });
  const cur = await readStaticSlot(t, args.owner, args.alias);
  if (cur === undefined)
    throw new EpEnvelopeError("internal", `the static slot for "${args.owner}/${args.alias}" vanished mid-terminal; a slot row is never deleted`);
  if (cur.row.lifecycleUid === args.lifecycleUid && cur.row.phase !== "retired")
    await casStaticSlot(t, { ...cur.row, phase: "retired" }, cur.revision);
  return "retired";
}

/** The boot-sweep resume decision, TOTAL over the phase enum: what the manager must do
 *  with a durable slot it did not adopt from a live inventory. */
export function planStaticSlotResume(row: StaticManagedSlotRow, adopted: boolean): "none" | "drive-terminal" {
  switch (row.phase) {
    case "retired":
      return "none";
    case "provisioning":
    case "terminalizing":
      // A crashed spawn (it never reached managed ownership) or a crashed terminal: both re-drive the
      // exact-op terminal (runStaticTerminal is total over the partial durable states).
      return "drive-terminal";
    case "active":
      // `adopted` is genuine live membership (the manager holds this incarnation as a managed
      // agent). Adopted -> this manager owns the live incarnation, leave it. NOT adopted -> no live
      // managed owner claimed the incarnation (a non-preserving restart, or an orphan the resume did
      // not claim): contain its broker authority and terminalize. The CALLER supplies `adopted` correctly per sweep: a boot sweep with a
      // resume pending DEFERS active slots (adoption has not run yet) rather than passing a false
      // adopted; the post-adoption sweep passes true membership.
      return adopted ? "none" : "drive-terminal";
    default: {
      const never: never = row.phase;
      throw new EpEnvelopeError("internal", `unhandled static slot phase ${String(never)}; the resume table is total by construction`);
    }
  }
}
