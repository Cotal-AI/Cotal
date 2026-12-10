/**
 * GUARDED RECONCILIATION of an endpoint issuance gate left FROZEN by a crashed re-registration
 * (SPEC §13.1 "the gate is left frozen for reconciliation").
 *
 * THE STATE THIS REPAIRS, and the only one it accepts: a manager restart was killed between the
 * barrier's freeze and the successor's completion. The gate is `frozen` under a `registration` op
 * whose holder no longer exists, so the freeze token's owner can never resume. Fail-closed is
 * correct and stays correct — but in THAT state the freeze protects nothing while blocking every
 * restart, and before this the operator's only exits were hand-driving internals or discarding
 * state.
 *
 * The repair itself is not new: it is the SHIPPED composition (`endpointRegistrationBarrier` +
 * a verified evictor), driven in the §13.1 order, with no raw writes. What is new is the GUARD in
 * front of it, which is the whole point of the command:
 *
 *   1. VERIFY THE HOLDER IS GONE, AFFIRMATIVELY. Not "the holder did not answer", not "a timeout
 *      elapsed" — a COMPLETE, single-server-proven CONNZ sweep that PROVES no connection attributes
 *      to the freeze-holder. Absence of evidence is `unknown`, and `unknown` REFUSES.
 *   2. LOG WHAT WAS FOUND, before mutating anything.
 *   3. REFUSE LOUD, NAMING WHICH CONDITION FAILED — an operator staring at a wedged mesh needs to
 *      know whether the holder is alive, whether liveness could not be established, or whether the
 *      gate simply is not in the state this repairs. "It refused" is not actionable.
 *
 * The probe sits ON TOP OF the barrier's own fail-closed eviction, never in place of it: BOTH must
 * pass. There is deliberately NO force flag and no path that discards gate state — a recovery path
 * whose failure mode is killing a live manager does not get an override.
 */
import {
  endpointRegistrationBarrier,
  loadEndpointRepairCursor, saveEndpointRepairCursor, deleteEndpointRepairCursor, repairCursorMatches,
} from "./endpoint-serve-kv.js";
import { epgateKey, parseEndpointGate, type EndpointGateRow, type EndpointRepairCursor } from "./lifecycle-state.js";
import { brokerRevocationPlan, completeFrozenRegistrationFromSpec, evictSupersededKeys, keyedCursorOfOp, KEYED_CURSOR_WITHOUT_STEP, withVerifiedKeys, type EpServeLedgerRow, type RecoveredLegacyKey } from "./endpoint-service.js";
import { EVICT_PRINCIPALS_MAX } from "./evict.js";
import { holderRepairPlanOf, HolderRepairRefused, repairByHolders, requireApplied, type BrokerStepAnswer, type HolderRepairPlan } from "./endpoint-repair-holders.js";
import type { KV } from "@nats-io/kv";
import { claimAttributedFreeze, type AttributedRepair } from "./endpoint-repair-proof.js";
import { settleAttributedRepair } from "./endpoint-repair-fence.js";

export { GateReconcileRefused, type GateReconcileCondition } from "./endpoint-reconcile-refused.js";
import { GateReconcileRefused } from "./endpoint-reconcile-refused.js";

/** The freeze-holder liveness verdict as the reconciler consumes it. `unestablishable` is kept
 *  DISTINCT from `unknown`: both refuse, but they tell the operator to fix different things (start
 *  the daemon vs. re-observe a mesh that could not be swept completely). */
export type HolderLiveness =
  | { state: "live"; detail: string }
  | { state: "gone"; detail: string }
  | { state: "unknown"; detail: string }
  | { state: "unestablishable"; detail: string };

/** The holder verdict an attributed repair records: the serving daemon is live by construction, and the
 *  repair proceeds on its executor's proof and the holder check instead (SPEC 13.1). */
const ATTRIBUTED_HOLDER: HolderLiveness = { state: "live", detail: "the serving instance; the repair proceeds on its registration executor's proof and the holder check (SPEC 13.1)" };

/** What the reconciliation found and did — returned on success, and logged either way. */
export interface GateReconcileReport {
  endpoint: string;
  instanceId: string;
  holderPrincipal: string;
  opId: string;
  freezeToken: number;
  /** The coordinate before the repair. */
  before: { generation: number; processEpoch: number; registrationRevision: number; nameAuthorityRevision: number };
  /** After reopen: generation always +1. A committed spec also adopts its revision and may advance processEpoch. */
  after: { generation: number; processEpoch: number; registrationRevision: number; nameAuthorityRevision: number };
  liveness: HolderLiveness;
  familyRows: number;
  revoked: string[];
  evicted: string[];
  /** Distinct holders this freeze must verify-evict (sorted). */
  holders: string[];
  /** Durable verified set at the start of this attempt (skipped). */
  holdersVerifiedBeforeAttempt: string[];
  /** Holders verify-evicted during this attempt. */
  holdersVerifiedThisAttempt: string[];
  /** Holders still required after this attempt (empty on success). */
  holdersRemaining: string[];
  /** Cleanup is best-effort after reopen. A retained cursor cannot match a later gate revision. */
  repairCursorCleanup: "deleted" | "retained";
  reopenedAtGeneration: number;
}

/** How many family ledger rows one repair revokes at a time. */
export const REVOKE_CONCURRENCY = 16;

/** The repair cursor for this exact binding: the stored one when its whole binding (key set included) still
 *  matches, else a fresh empty one saved over it. */
async function openRepairCursor(
  kv: KV, endpoint: string, instanceId: string,
  bound: { opId: string; freezeToken: number; holders: string[] },
  userKeys: string[] | undefined, recoveredCredentialId: string | undefined, log: (line: string) => void,
): Promise<{ cursor: EndpointRepairCursor; cursorRevision: number | null }> {
  const { opId, freezeToken, holders } = bound;
  const stored = await loadEndpointRepairCursor(kv, endpoint, instanceId);
  if (userKeys === undefined && stored && keyedCursorOfOp(stored.cursor, bound)) throw brokerRefused(new Error(KEYED_CURSOR_WITHOUT_STEP));
  if (stored && repairCursorMatches(stored.cursor, { ...bound, ...(userKeys ? { userKeys } : {}) })) {
    log(`repair cursor: resume op=${opId} freezeToken=${freezeToken} verified=${stored.cursor.verified.length}/${holders.length}`);
    return { cursor: stored.cursor, cursorRevision: stored.revision };
  }
  const cursor: EndpointRepairCursor = {
    v: 1, opId, freezeToken, holders, verified: [],
    ...(userKeys ? { userKeys, revokedKeys: [], verifiedKeys: [] } : {}),
    ...(recoveredCredentialId ? { recoveredCredentialId } : {}),
  };
  const cursorRevision = await saveEndpointRepairCursor(kv, endpoint, instanceId, cursor, stored ? stored.revision : null);
  log(`repair cursor: restart op=${opId} freezeToken=${freezeToken} holders=${holders.length} (prior cursor discarded)`);
  return { cursor, cursorRevision };
}

/** The repair's keyed verify-evict: sweeps of at most EVICT_PRINCIPALS_MAX KEYS, recorded per key; a holder is
 *  done once all of its keys are, and a holder with no superseded key (the freeze-holder that staged none) has
 *  nothing to evict. Refuses `eviction-unverified` with the durable count. */
async function evictKeyed(
  plan: BrokerPlan, revokedKeys: string[], boundHolders: string[], cursor: EndpointRepairCursor, cursorRevision: number | null,
  evictHolders: (holderPrincipals: readonly string[], userKeys?: readonly string[]) => Promise<boolean[]>,
  save: (cursor: EndpointRepairCursor, revision: number | null) => Promise<number>,
): Promise<{ cursor: EndpointRepairCursor; cursorRevision: number | null }> {
  try {
    await evictSupersededKeys(revokedKeys, plan.holderOf, new Set(cursor.verifiedKeys ?? []), evictHolders, async (keys) => {
      cursor = withVerifiedKeys(cursor, keys, plan.holderOf);
      cursorRevision = await save(cursor, cursorRevision);
    });
  } catch (e) {
    throw Object.assign(new GateReconcileRefused("eviction-unverified", `eviction of the superseded keys was NOT verified gone — the gate stays frozen (fail-closed, SPEC 13.1). Durable progress: ${(cursor.verifiedKeys ?? []).length} of ${revokedKeys.length} key(s) verified. Cause: ${(e as Error)?.message ?? String(e)}`), { cause: e });
  }
  const keyless = boundHolders.filter((h) => !revokedKeys.some((k) => plan.holderOf.get(k) === h));
  if (keyless.some((h) => !cursor.verified.includes(h))) {
    cursor = { ...cursor, verified: [...new Set([...cursor.verified, ...keyless])].sort() };
    cursorRevision = await save(cursor, cursorRevision);
  }
  return { cursor, cursorRevision };
}

type BrokerPlan = Awaited<ReturnType<typeof brokerRevocationPlan>>;

const brokerRefused = (e: unknown) => new GateReconcileRefused("broker-revocation-refused", `the superseded family could not be revoked at the broker — the gate stays frozen (fail-closed, SPEC 13.1): ${(e as Error)?.message ?? String(e)}`);

/** The repair's broker step, before any eviction, for the whole key set on every attempt: a cursor cannot prove
 *  that the broker serving now applied an earlier attempt's publication, so only the step's own answer counts.
 *  Re-publishing a claim that already carries every key is idempotent. The cursor then records every key. */
async function applyBrokerStep(
  plan: BrokerPlan,
  revokeAtBroker: (keys: readonly { key: string; at: number; raise?: true }[]) => Promise<BrokerStepAnswer>,
  cursor: EndpointRepairCursor,
  cursorRevision: number | null,
  save: (cursor: EndpointRepairCursor, revision: number | null) => Promise<number>,
  log: (line: string) => void,
  recordRecoveredKey?: (credentialId: string, credentialKey: string, iat: number) => Promise<void>,
): Promise<{ cursor: EndpointRepairCursor; cursorRevision: number | null }> {
  if (plan.keys.length > 0) {
    try { requireApplied(await revokeAtBroker(plan.keys)); } catch (e) { throw brokerRefused(e); }
  }
  // The broker confirmed the recovered pre-upgrade key revoked: record it on its row (SPEC 13.1).
  if (plan.recovered) await recordRecoveredKey?.(plan.recovered.credentialId, plan.recovered.key, plan.recovered.iat);
  if ((cursor.revokedKeys ?? []).length !== (cursor.userKeys ?? []).length) {
    cursor = { ...cursor, revokedKeys: [...cursor.userKeys!] };
    cursorRevision = await save(cursor, cursorRevision);
  }
  log(`  revoked at the broker: ${plan.keys.length} key(s), confirmed by the broker serving now`);
  return { cursor, cursorRevision };
}

type ReconcileOptions = Parameters<typeof reconcileEndpointGate>[0];
type FamilyEviction = {
  cursor: EndpointRepairCursor; cursorRevision: number | null; evicted: string[];
  holdersVerifiedBeforeAttempt: string[]; holdersRemaining: string[]; boundHolders: string[];
};

/** The repair's eviction with the keyed cursor (the default): plan from the ledger rows, broker step when given,
 *  then verify-evict by key with the step and by holder without, recording progress in the cursor. */
async function evictFamily(
  opts: ReconcileOptions, barrier: ReturnType<typeof endpointRegistrationBarrier>,
  ctx: { key: string; opId: string; freezeToken: number; freezeHolder: string; rows: EpServeLedgerRow[] },
): Promise<FamilyEviction> {
  const { kv, endpoint, instanceId, log } = opts;
  const { key, opId, freezeToken, rows } = ctx;
  const row = { principal: ctx.freezeHolder };
  // The keys the broker must refuse, as a registration barrier plans them (SPEC 13.1).
  const plan = opts.revokeAtBroker ? await brokerRevocationPlan(rows, opts.recoverLegacyKey).catch((e: unknown) => { throw brokerRefused(e); }) : undefined;
  const userKeys = plan ? plan.keys.map((k) => k.key).sort() : undefined;

  // Evict every distinct family holder, and the freeze-holder itself even when it staged no rows —
  // the probe proved it gone, and the barrier's verify is what makes that durable rather than a
  // snapshot. An unverified eviction aborts and LEAVES THE GATE FROZEN (unchanged §13.1 posture).
  const holders = [...new Set([row.principal, ...rows.map((r) => r.holderPrincipal)])];
  const boundHolders = [...holders].sort();
  let { cursor, cursorRevision } = await openRepairCursor(kv, endpoint, instanceId, { opId, freezeToken, holders: boundHolders }, userKeys, plan?.recoveredCredentialId, log);
  const save = (c: EndpointRepairCursor, rev: number | null) => saveEndpointRepairCursor(kv, endpoint, instanceId, c, rev);
  if (plan && opts.revokeAtBroker) ({ cursor, cursorRevision } = await applyBrokerStep(plan, opts.revokeAtBroker, cursor, cursorRevision, save, log, barrier.recordRecoveredKey));
  const revokedKeys = plan ? cursor.userKeys! : undefined;
  const skipped = new Set(cursor.verified);
  const holdersVerifiedBeforeAttempt = [...cursor.verified];
  for (const h of boundHolders) if (skipped.has(h)) log(`  already verified (durable): ${h}`);
  // Every holder still required is verify-evicted in bounded sets: one shared scan → KICK → verify
  // sweep per EVICT_PRINCIPALS_MAX holders instead of one per holder. Each sweep's verified holders
  // are recorded in one CAS-pinned cursor write before the next sweep starts, so a partial answer or
  // a refused later sweep still leaves durable progress, and any unverified holder keeps the gate
  // frozen.
  // With the broker step eviction is keyed (below); without it, by holder (the loop after it).
  const pendingHolders = plan ? [] : boundHolders.filter((h) => !skipped.has(h));
  const evicted: string[] = [];
  if (plan && revokedKeys) {
    const before = new Set(cursor.verified);
    ({ cursor, cursorRevision } = await evictKeyed(plan, revokedKeys, boundHolders, cursor, cursorRevision, opts.evictHolders, save));
    for (const h of cursor.verified) if (!before.has(h)) { evicted.push(h); log(`  verified evicted: ${h} (${cursor.verified.length}/${boundHolders.length})`); }
  }
  for (let i = 0; i < pendingHolders.length; i += EVICT_PRINCIPALS_MAX) {
    const sweep = pendingHolders.slice(i, i + EVICT_PRINCIPALS_MAX);
    let verified: boolean[];
    try {
      verified = await opts.evictHolders(sweep);
      if (verified.length !== sweep.length)
        throw new Error(`the evictor answered ${verified.length} verdict(s) for ${sweep.length} holder(s)`);
    } catch (e) {
      throw new GateReconcileRefused(
        "eviction-unverified",
        `eviction verification for ${sweep.length} holder(s) was interrupted — the gate stays frozen (fail-closed, SPEC 13.1). Durable progress: ${cursor.verified.length} completed, ${boundHolders.length - cursor.verified.length} remaining. Cause: ${(e as Error)?.message ?? String(e)}`,
      );
    }
    const evictedNow = sweep.filter((_, j) => verified[j] === true);
    if (evictedNow.length > 0) {
      evicted.push(...evictedNow);
      cursor = { ...cursor, verified: [...new Set([...cursor.verified, ...evictedNow])].sort() };
      cursorRevision = await saveEndpointRepairCursor(kv, endpoint, instanceId, cursor, cursorRevision);
      for (const h of evictedNow) log(`  verified evicted: ${h} (${cursor.verified.length}/${boundHolders.length})`);
    }
    const unverified = sweep.filter((_, j) => verified[j] !== true);
    if (unverified.length > 0)
      throw new GateReconcileRefused(
        "eviction-unverified",
        `eviction of ${unverified.map((h) => `"${h}"`).join(", ")} was NOT verified gone — the gate stays frozen (fail-closed, SPEC 13.1). Nothing was reopened; the revocations above are deny-new and safe to leave. Durable progress: ${cursor.verified.length} completed, ${boundHolders.length - cursor.verified.length} remaining.`,
      );
  }
  const holdersRemaining = boundHolders.filter((h) => !cursor.verified.includes(h));
  if (holdersRemaining.length !== 0)
    throw new GateReconcileRefused(
      "eviction-unverified",
      `repair of ${key} still has ${holdersRemaining.length} unverified holder(s) — the gate stays frozen.`,
    );
  return { cursor, cursorRevision, evicted, holdersVerifiedBeforeAttempt, holdersRemaining, boundHolders };
}

/** The repair's eviction with the holder-only cursor ({@link repairByHolders}): the freeze-holder is evicted with
 *  the family, and every refusal keeps the gate frozen under its named condition. */
async function evictFamilyByHolders(
  opts: ReconcileOptions,
  ctx: { opId: string; freezeToken: number; freezeHolder: string; rows: EpServeLedgerRow[]; plan: HolderRepairPlan | undefined },
): Promise<FamilyEviction> {
  const { kv, endpoint, instanceId, log } = opts;
  const boundHolders = [...new Set([ctx.freezeHolder, ...ctx.rows.map((r) => r.holderPrincipal)])].sort();
  try {
    const done = await repairByHolders({
      opId: ctx.opId, freezeToken: ctx.freezeToken, holders: boundHolders, log, evict: opts.evictHolders,
      cursor: {
        load: () => loadEndpointRepairCursor(kv, endpoint, instanceId),
        save: (c, rev) => saveEndpointRepairCursor(kv, endpoint, instanceId, c, rev),
      },
      ...(ctx.plan && opts.revokeAtBroker ? { step: { plan: ctx.plan, revokeAtBroker: opts.revokeAtBroker } } : {}),
    });
    for (const h of done.evicted) log(`  verified evicted: ${h}`);
    return { cursor: done.cursor, cursorRevision: done.revision, evicted: done.evicted, holdersVerifiedBeforeAttempt: [], holdersRemaining: [], boundHolders };
  } catch (e) {
    if (!(e instanceof HolderRepairRefused)) throw e;
    if (e.stage === "broker") throw brokerRefused(e);
    throw new GateReconcileRefused("eviction-unverified", `eviction was NOT verified gone — the gate stays frozen (fail-closed, SPEC 13.1). ${e.message}`);
  }
}

/** The freeze-holder-gone guard of an unattributed freeze (SPEC 13.1): the holder, and a distinct
 *  registration executor when the caller names one, must be affirmatively gone. */
async function guardHolderGone(
  opts: { probeHolder: (principal: string) => Promise<HolderLiveness>; probeRegistrationExecutor?: (holderPrincipal: string) => Promise<HolderLiveness> },
  row: EndpointGateRow,
  log: (line: string) => void,
): Promise<HolderLiveness> {
  const liveness = await opts.probeHolder(row.principal);
  if (!liveness || typeof liveness !== "object")
    throw new GateReconcileRefused("liveness-unestablishable", `the freeze-holder "${row.principal}" returned malformed liveness evidence`);
  log(`freeze-holder ${row.principal}: ${liveness.state} — ${liveness.detail}`);
  if (liveness.state === "live")
    throw new GateReconcileRefused(
      "holder-alive",
      `the freeze-holder "${row.principal}" is ALIVE (${liveness.detail}) — the freeze is protecting an op that is still running. Refusing: reconciling here would revoke and evict a live incarnation's credential family. Stop that process first, then re-run.`,
    );
  if (liveness.state === "unknown")
    throw new GateReconcileRefused(
      "holder-unknown",
      `the liveness of freeze-holder "${row.principal}" is UNKNOWN (${liveness.detail}) — the sweep could not prove it absent, and absence of evidence is not evidence of absence. Refusing: a holder that may still be live is treated as live.`,
    );
  if (liveness.state === "unestablishable")
    throw new GateReconcileRefused(
      "liveness-unestablishable",
      `liveness for freeze-holder "${row.principal}" CANNOT BE ESTABLISHED (${liveness.detail}) — without the oracle this repair has no affirmative check to stand on, and it will not infer death from silence.`,
    );

  if (liveness.state !== "gone")
    throw new GateReconcileRefused("liveness-unestablishable", `the freeze-holder "${row.principal}" did not return an affirmative gone verdict; refusing malformed liveness evidence`);

  if (opts.probeRegistrationExecutor) {
    const executor = await opts.probeRegistrationExecutor(row.principal);
    if (!executor || typeof executor !== "object")
      throw new GateReconcileRefused("liveness-unestablishable", `the registration executor for "${row.principal}" returned malformed liveness evidence`);
    log(`registration-executor for ${row.principal}: ${executor.state}: ${executor.detail}`);
    if (executor.state !== "gone") {
      const condition = executor.state === "live" ? "holder-alive"
        : executor.state === "unknown" ? "holder-unknown" : "liveness-unestablishable";
      throw new GateReconcileRefused(condition,
        `the registration executor for "${row.principal}" is ${executor.state.toUpperCase()} (${executor.detail}); refusing to reconcile a registration whose executor is not proven gone`);
    }
  }
  return liveness;
}

/**
 * Reconcile ONE frozen gate. Every seam the guard depends on is injected, so the command wires the
 * real ones and the smoke drives the real barrier against an ephemeral broker.
 *
 * `probeHolder` is the AFFIRMATIVE check. It must return `gone` only on a proven-absent verdict;
 * everything else — including any form of "we did not hear back" — must be `unknown` or
 * `unestablishable`. It is a parameter and not an inlined call so that this ordering (probe, then
 * refuse, THEN mutate) is structural: the barrier is not even constructed until the probe passed.
 */
export async function reconcileEndpointGate(opts: {
  kv: KV;
  space: string;
  endpoint: string;
  instanceId: string;
  probeHolder: (principal: string) => Promise<HolderLiveness>;
  /** Additional registration authority when the executor differs from the serve holder.
   * The host derives that authority from the observed holder, never the recovery requester.
   * Every verdict other than affirmative gone refuses before any repair mutation. */
  probeRegistrationExecutor?: (holderPrincipal: string) => Promise<HolderLiveness>;
  /** Verify-evict a SET of holders in one shared sweep, answering `verifiedGone` per holder in
   *  input order. Throwing means nothing in the set is verified. */
  evictHolders: (holderPrincipals: readonly string[], userKeys?: readonly string[]) => Promise<boolean[]>;
  /** The same broker revocation a registration barrier runs (SPEC 13.1): when given, the family's keys are
   *  revoked at the broker after the ledger revoke and before any eviction, and eviction is by key. A normal
   *  return is applied; `{ skipped }` is accepted only with the holder-only cursor. */
  revokeAtBroker?: (keys: readonly { key: string; at: number; raise?: true }[]) => Promise<BrokerStepAnswer>;
  /** The composition's own plan, read before the ledger revoke; requires `cursorMode: "holders"`. */
  brokerPlan?: (family: readonly EpServeLedgerRow[]) => Promise<HolderRepairPlan>;
  /** `"holders"`: the cursor carries no key fields and no verdict is resumed ({@link repairByHolders}). */
  cursorMode?: "holders";
  /** A pre-upgrade row's key, from evidence bound to that row; used only with {@link revokeAtBroker}. */
  recoverLegacyKey?: (row: EpServeLedgerRow) => Promise<RecoveredLegacyKey | undefined> | RecoveredLegacyKey | undefined;
  log: (line: string) => void;
  /** Records store: same-op Phase-3 completion reads the spec key. Required so a missing store cannot silently abort-reopen a committed write. */
  recordsKv: KV;
  /** The freeze the caller observed: a gate under another op or another freeze refuses `raced` first. */
  expectedFreeze?: { opId: string; opToken: number };
  /** A daemon-endpoint repair's own proof and claim (SPEC 13.1). An attributed freeze is repaired only
   *  with it, and it repairs only an attributed freeze ({@link claimAttributedFreeze}). */
  attributedRepair?: AttributedRepair;
}): Promise<GateReconcileReport> {
  const { kv, space, endpoint, instanceId, log, recordsKv } = opts;

  // ---- 1. Observe the gate RAW: the freeze token IS the row revision, and the dead op's opId is
  // on the row. Both are needed to complete that op's obligation rather than start a new one.
  const key = epgateKey(endpoint, instanceId);
  const entry = await kv.get(key);
  if (!entry || entry.operation !== "PUT")
    throw new GateReconcileRefused("no-gate", `no endpoint gate at ${key} — nothing to reconcile (check the endpoint and instanceId)`);
  const row: EndpointGateRow = parseEndpointGate(entry.value, key);
  const freezeToken = row.op?.repairClaim?.freezeToken ?? entry.revision;

  log(`gate ${key}: state=${row.state} generation=${row.generation} processEpoch=${row.processEpoch} registrationRevision=${row.registrationRevision} nameAuthorityRevision=${row.nameAuthorityRevision} op=${JSON.stringify(row.op ?? null)} holder=${row.principal} revision=${freezeToken}`);

  if (row.state !== "frozen")
    throw new GateReconcileRefused("not-frozen", `the gate at ${key} is "${row.state}", not "frozen" — this reconciles a frozen gate only, and an open gate needs no repair`);
  if (row.op.kind !== "registration")
    throw new GateReconcileRefused("wrong-op-kind", `the gate at ${key} is frozen under a "${row.op.kind}" op, not a registration — this completes a crashed REGISTRATION's §13.1 obligation only; refusing to reinterpret another op's intent`);
  const opId = row.op.opId;
  if (opts.expectedFreeze && (opts.expectedFreeze.opId !== opId || opts.expectedFreeze.opToken !== freezeToken))
    throw new GateReconcileRefused("raced", `the gate at ${key} is frozen under op ${opId} at ${freezeToken}, not the freeze this repair observed; nothing was written`, undefined, true);
  const barrier = endpointRegistrationBarrier(kv, space, { endpoint, instanceId, opId });
  if (row.serviceAuthority) await barrier.enumerate();

  // An attributed freeze proves its executor finished and is claimed instead (SPEC 13.1).
  const attributed = row.op.executor || opts.attributedRepair
    ? await claimAttributedFreeze(kv, { endpoint, instanceId, row, revision: entry.revision, repair: opts.attributedRepair,
      enumerate: () => barrier.enumerate(), composed: opts.revokeAtBroker !== undefined, ...(opts.recoverLegacyKey ? { recoverLegacyKey: opts.recoverLegacyKey } : {}), log })
    : undefined;

  // ---- 2. THE GUARD. Affirmative liveness, before anything is mutated.
  const liveness = attributed ? ATTRIBUTED_HOLDER : await guardHolderGone(opts, row, log);

  // ---- 3. Only now: the shipped composition, in the §13.1 order, over the DEAD op's own id.
  // The repair evicts the family in bounded sets below, so the barrier is built without an evictor
  // (its own default is fail-closed) and is used here for enumerate, revoke and reopen.


  const rows = await barrier.enumerate();
  log(`family: ${rows.length} ledger row(s)`);
  // A composed plan is read before any write, so its split and any refusal are decided first (SPEC 13.1).
  const holderPlan = await holderRepairPlanOf(opts, rows).catch((e: unknown) => { throw brokerRefused(e); });
  // Deny-new BEFORE kill-live — the precondition eviction's name carries. Revocations are
  // independent per row, so they run REVOKE_CONCURRENCY at a time; every one of them settles before
  // a failure is reported, so no write is still in flight when the repair refuses.
  const revoked: string[] = [];
  for (let i = 0; i < rows.length; i += REVOKE_CONCURRENCY) {
    const batch = rows.slice(i, i + REVOKE_CONCURRENCY);
    const settled = await Promise.allSettled(batch.map((r) => (r.state === "active" ? barrier.revoke(r) : undefined)));
    const failed = settled.find((x): x is PromiseRejectedResult => x.status === "rejected");
    if (failed) throw failed.reason;
    for (const r of batch) {
      if (r.state === "active") {
        revoked.push(r.credentialId);
        log(`  revoked ${r.credentialId} (${r.holderPrincipal})`);
      } else log(`  ${r.state}: ${r.credentialId} (${r.holderPrincipal})`);
    }
  }

  const eviction = opts.cursorMode === "holders"
    ? await evictFamilyByHolders(opts, { opId, freezeToken, freezeHolder: row.principal, rows, plan: holderPlan })
    : await evictFamily(opts, barrier, { key, opId, freezeToken, freezeHolder: row.principal, rows });
  const { cursor, cursorRevision, holdersVerifiedBeforeAttempt, holdersRemaining, boundHolders } = eviction;
  const evictedHolders = eviction.evicted;

  // ---- 4. Token-pinned reopen. If the dead op's spec write committed, finish THAT op
  // (promote + reopen at the committed registrationRevision, advancing processEpoch for a
  // re-registration). Only a definite no-commit abort-reopens at the unchanged coordinate. A lost
  // CAS on either reopen wrote nothing and refuses `raced`; a reopen that throws may have committed,
  // so its error propagates.
  const reopenedAtGeneration = row.generation + 1;
  let processEpochAfter = row.processEpoch;
  let registrationRevisionAfter = row.registrationRevision;
  const finished = attributed
    ? await settleAttributedRepair(recordsKv, barrier, { endpoint, instanceId, row, gateToken: attributed.gateToken, stream: opts.attributedRepair!.stream,
      op: { opId, opToken: attributed.opToken, specDigest: row.op.intent!.specDigest } })
    : await completeFrozenRegistrationFromSpec(recordsKv, {
      endpoint, instanceId, barrier, freezeToken,
      gate: {
        generation: row.generation, processEpoch: row.processEpoch,
        registrationRevision: row.registrationRevision, nameAuthorityRevision: row.nameAuthorityRevision,
      },
    });
  if (finished.completed) {
    processEpochAfter = finished.processEpoch;
    registrationRevisionAfter = finished.registrationRevision;
    log(`same-op spec recovery: ${"aborted" in finished ? "fenced and aborted" : "committed"} registrationRevision=${registrationRevisionAfter} processEpoch=${processEpochAfter}`);
  } else if (finished.fenced) {
    throw new GateReconcileRefused("spec-advanced", `the spec of ${key} carries a repair fence or a write this registration did not make (${finished.fenced.outcome}); the gate stays frozen`);
  } else {
    const reopened = !finished.raced && await barrier.reopen(freezeToken, {
      generation: reopenedAtGeneration,
      processEpoch: row.processEpoch,
      registrationRevision: row.registrationRevision,
      nameAuthorityRevision: row.nameAuthorityRevision,
    });
    if (!reopened)
      throw new GateReconcileRefused(
        "raced",
        `the token-pinned reopen of ${key} lost its CAS — a newer barrier moved the gate while this repair ran. Nothing was reopened; re-observe before retrying.`,
      );
  }

  // The gate is already open, so cleanup cannot be a correctness precondition. Delete with the
  // cursor's own revision; if it fails, retain the row and rely on its exact freeze-token binding.
  // A later freeze necessarily has a different gate revision and overwrites it with empty progress
  // before any holder can be skipped.
  let repairCursorCleanup: "deleted" | "retained" = "deleted";
  try {
    await deleteEndpointRepairCursor(kv, endpoint, instanceId, cursorRevision!);
    log(`repair cursor: deleted after reopen`);
  } catch (e) {
    repairCursorCleanup = "retained";
    log(`repair cursor: cleanup retained a safely freeze-bound cursor: ${(e as Error)?.message ?? String(e)}`);
  }

  log(`✓ gate ${key} reopened at generation=${reopenedAtGeneration}, processEpoch=${processEpochAfter}, registrationRevision=${registrationRevisionAfter}; family revoked this attempt (${revoked.length}), verify-evicted this attempt (${evictedHolders.length}), durable verified ${cursor.verified.length}/${boundHolders.length}, cursor cleanup ${repairCursorCleanup}`);
  return {
    endpoint, instanceId, holderPrincipal: row.principal, opId, freezeToken,
    before: {
      generation: row.generation, processEpoch: row.processEpoch,
      registrationRevision: row.registrationRevision, nameAuthorityRevision: row.nameAuthorityRevision,
    },
    after: {
      generation: reopenedAtGeneration, processEpoch: processEpochAfter,
      registrationRevision: registrationRevisionAfter, nameAuthorityRevision: row.nameAuthorityRevision,
    },
    liveness, familyRows: rows.length, revoked, evicted: evictedHolders,
    holders: boundHolders,
    holdersVerifiedBeforeAttempt,
    holdersVerifiedThisAttempt: evictedHolders,
    holdersRemaining,
    repairCursorCleanup,
    reopenedAtGeneration,
  };
}
