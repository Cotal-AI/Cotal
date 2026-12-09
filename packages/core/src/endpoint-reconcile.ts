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
import { brokerRevocationPlan, completeFrozenRegistrationFromSpec, type EpServeLedgerRow } from "./endpoint-service.js";
import { EVICT_PRINCIPALS_MAX } from "./evict.js";
import type { KV } from "@nats-io/kv";

/** Which guard refused. The command prints this verbatim, and the smoke asserts on it, so a refusal
 *  can never be confused with a different refusal — the failure mode where an operator reads
 *  "refused" and force-retries the wrong thing. */
export type GateReconcileCondition =
  /** No gate row at the coordinate — nothing to reconcile (a typo'd endpoint/instanceId). */
  | "no-gate"
  /** The gate is `open` or `retired`: this repairs a frozen gate only. */
  | "not-frozen"
  /** Frozen under a takeover/activation/retirement op — this completes a REGISTRATION's obligation. */
  | "wrong-op-kind"
  /** The freeze-holder still holds a live connection. The freeze is protecting a live op. */
  | "holder-alive"
  /** The sweep under-reported (no responder, truncation, unproven single-server mode). May be live. */
  | "holder-unknown"
  /** The oracle could not be consulted at all, or answered unusably (unreachable, unprovisioned,
   *  garbled, or a reply that did not echo the principal asked about). */
  | "liveness-unestablishable"
  /** A holder's eviction was not VERIFIED gone — the barrier's own fail-closed step. */
  | "eviction-unverified"
  /** The broker revocation step refused (unproven topology, stripped signer, no system seed, an unconfirmed
   *  push, an unbound pre-upgrade row): the superseded keys are not refused at the broker, so the gate stays
   *  frozen. The ledger revocations stand. */
  | "broker-revocation-refused"
  /** The token-pinned reopen lost its CAS: a newer barrier moved the gate. Re-observe. */
  | "raced";

/** A refusal, carrying the condition as DATA rather than only as prose. */
export class GateReconcileRefused extends Error {
  constructor(
    readonly condition: GateReconcileCondition,
    message: string,
  ) {
    super(message);
    this.name = "GateReconcileRefused";
  }
}

/** The freeze-holder liveness verdict as the reconciler consumes it. `unestablishable` is kept
 *  DISTINCT from `unknown`: both refuse, but they tell the operator to fix different things (start
 *  the daemon vs. re-observe a mesh that could not be swept completely). */
export type HolderLiveness =
  | { state: "live"; detail: string }
  | { state: "gone"; detail: string }
  | { state: "unknown"; detail: string }
  | { state: "unestablishable"; detail: string };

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

/** One bounded eviction sweep: by holder without the broker step, by each holder's superseded keys with it
 *  (a holder with no superseded key has nothing to evict). */
async function evictSweep(
  sweep: string[], revokedKeys: string[] | undefined, plan: BrokerPlan | undefined,
  evictHolders: (holderPrincipals: readonly string[], userKeys?: readonly string[]) => Promise<boolean[]>,
): Promise<boolean[]> {
  if (revokedKeys === undefined) return evictHolders(sweep);
  const sweepKeys = revokedKeys.filter((k) => sweep.includes(plan!.holderOf.get(k)!));
  return sweepKeys.length === 0 ? sweep.map(() => true) : evictHolders(sweep, sweepKeys);
}

/** `cursor` with `holders` and, when keyed, `keys` added as verified. */
function withVerified(cursor: EndpointRepairCursor, holders: string[], keys: string[] | undefined): EndpointRepairCursor {
  return {
    ...cursor, verified: [...new Set([...cursor.verified, ...holders])].sort(),
    ...(keys ? { verifiedKeys: [...new Set([...(cursor.verifiedKeys ?? []), ...keys])].sort() } : {}),
  };
}

type BrokerPlan = Awaited<ReturnType<typeof brokerRevocationPlan>>;

const brokerRefused = (e: unknown) => new GateReconcileRefused("broker-revocation-refused", `the superseded family could not be revoked at the broker — the gate stays frozen (fail-closed, SPEC 13.1): ${(e as Error)?.message ?? String(e)}`);

/** The repair's broker step, before any eviction: revoke each planned key the cursor does not already record
 *  as applied, then record every key applied, so a resumed repair neither skips nor repeats it. */
async function applyBrokerStep(
  plan: BrokerPlan,
  revokeAtBroker: (keys: readonly { key: string; at: number; raise?: true }[]) => Promise<void>,
  cursor: EndpointRepairCursor,
  cursorRevision: number | null,
  save: (cursor: EndpointRepairCursor, revision: number | null) => Promise<number>,
  log: (line: string) => void,
): Promise<{ cursor: EndpointRepairCursor; cursorRevision: number | null }> {
  const done = new Set(cursor.revokedKeys ?? []);
  const todo = plan.keys.filter((k) => !done.has(k.key));
  if (todo.length > 0) {
    try { await revokeAtBroker(todo); } catch (e) { throw brokerRefused(e); }
    cursor = { ...cursor, revokedKeys: [...cursor.userKeys!] };
    cursorRevision = await save(cursor, cursorRevision);
  }
  log(`  revoked at the broker: ${todo.length} key(s), ${plan.keys.length - todo.length} already applied (durable)`);
  return { cursor, cursorRevision };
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
   *  revoked at the broker after the ledger revoke and before any eviction, and eviction is by key. */
  revokeAtBroker?: (keys: readonly { key: string; at: number; raise?: true }[]) => Promise<void>;
  /** A pre-upgrade row's key, from evidence bound to that row; used only with {@link revokeAtBroker}. */
  recoverLegacyKey?: (row: EpServeLedgerRow) => Promise<string | undefined> | string | undefined;
  log: (line: string) => void;
  /** Records store: same-op Phase-3 completion reads the spec key. Required so a missing store cannot silently abort-reopen a committed write. */
  recordsKv: KV;
}): Promise<GateReconcileReport> {
  const { kv, space, endpoint, instanceId, log, recordsKv } = opts;

  // ---- 1. Observe the gate RAW: the freeze token IS the row revision, and the dead op's opId is
  // on the row. Both are needed to complete that op's obligation rather than start a new one.
  const key = epgateKey(endpoint, instanceId);
  const entry = await kv.get(key);
  if (!entry || entry.operation !== "PUT")
    throw new GateReconcileRefused("no-gate", `no endpoint gate at ${key} — nothing to reconcile (check the endpoint and instanceId)`);
  const row: EndpointGateRow = parseEndpointGate(entry.value, key);
  const freezeToken = entry.revision;

  log(`gate ${key}: state=${row.state} generation=${row.generation} processEpoch=${row.processEpoch} registrationRevision=${row.registrationRevision} nameAuthorityRevision=${row.nameAuthorityRevision} op=${JSON.stringify(row.op ?? null)} holder=${row.principal} revision=${freezeToken}`);

  if (row.state !== "frozen")
    throw new GateReconcileRefused("not-frozen", `the gate at ${key} is "${row.state}", not "frozen" — this reconciles a frozen gate only, and an open gate needs no repair`);
  if (row.op.kind !== "registration")
    throw new GateReconcileRefused("wrong-op-kind", `the gate at ${key} is frozen under a "${row.op.kind}" op, not a registration — this completes a crashed REGISTRATION's §13.1 obligation only; refusing to reinterpret another op's intent`);
  const opId = row.op.opId;
  const barrier = endpointRegistrationBarrier(kv, space, { endpoint, instanceId, opId });
  if (row.serviceAuthority) await barrier.enumerate();


  // ---- 2. THE GUARD. Affirmative liveness, before anything is mutated.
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

  // ---- 3. Only now: the shipped composition, in the §13.1 order, over the DEAD op's own id.
  // The repair evicts the family in bounded sets below, so the barrier is built without an evictor
  // (its own default is fail-closed) and is used here for enumerate, revoke and reopen.


  const rows = await barrier.enumerate();
  log(`family: ${rows.length} ledger row(s)`);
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

  // The keys the broker must refuse, as a registration barrier plans them (SPEC 13.1).
  let plan: BrokerPlan | undefined;
  if (opts.revokeAtBroker) {
    try { plan = await brokerRevocationPlan(rows, opts.recoverLegacyKey); } catch (e) { throw brokerRefused(e); }
  }
  const userKeys = plan ? plan.keys.map((k) => k.key).sort() : undefined;

  // Evict every distinct family holder, and the freeze-holder itself even when it staged no rows —
  // the probe proved it gone, and the barrier's verify is what makes that durable rather than a
  // snapshot. An unverified eviction aborts and LEAVES THE GATE FROZEN (unchanged §13.1 posture).
  const holders = [...new Set([row.principal, ...rows.map((r) => r.holderPrincipal)])];
  const boundHolders = [...holders].sort();
  let { cursor, cursorRevision } = await openRepairCursor(kv, endpoint, instanceId, { opId, freezeToken, holders: boundHolders }, userKeys, plan?.recoveredCredentialId, log);
  let revokedKeys: string[] | undefined;
  if (plan && opts.revokeAtBroker) {
    ({ cursor, cursorRevision } = await applyBrokerStep(plan, opts.revokeAtBroker, cursor, cursorRevision,
      (c, rev) => saveEndpointRepairCursor(kv, endpoint, instanceId, c, rev), log));
    revokedKeys = cursor.userKeys!;
  }
  const skipped = new Set(cursor.verified);
  const holdersVerifiedBeforeAttempt = [...cursor.verified];
  for (const h of boundHolders) if (skipped.has(h)) log(`  already verified (durable): ${h}`);
  // Every holder still required is verify-evicted in bounded sets: one shared scan → KICK → verify
  // sweep per EVICT_PRINCIPALS_MAX holders instead of one per holder. Each sweep's verified holders
  // are recorded in one CAS-pinned cursor write before the next sweep starts, so a partial answer or
  // a refused later sweep still leaves durable progress, and any unverified holder keeps the gate
  // frozen.
  const pendingHolders = boundHolders.filter((h) => !skipped.has(h));
  const evicted: string[] = [];
  for (let i = 0; i < pendingHolders.length; i += EVICT_PRINCIPALS_MAX) {
    const sweep = pendingHolders.slice(i, i + EVICT_PRINCIPALS_MAX);
    let verified: boolean[];
    try {
      verified = await evictSweep(sweep, revokedKeys, plan, opts.evictHolders);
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
      cursor = withVerified(cursor, evictedNow, revokedKeys?.filter((k) => evictedNow.includes(plan!.holderOf.get(k)!)));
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

  // ---- 4. Token-pinned reopen. If the dead op's spec write committed, finish THAT op
  // (promote + reopen at the committed registrationRevision, advancing processEpoch for a
  // re-registration). Only a definite no-commit abort-reopens at the unchanged coordinate. A lost
  // CAS on either reopen wrote nothing and refuses `raced`; a reopen that throws may have committed,
  // so its error propagates.
  const reopenedAtGeneration = row.generation + 1;
  let processEpochAfter = row.processEpoch;
  let registrationRevisionAfter = row.registrationRevision;
  const finished = await completeFrozenRegistrationFromSpec(recordsKv, {
    endpoint, instanceId, barrier, freezeToken,
    gate: {
      generation: row.generation, processEpoch: row.processEpoch,
      registrationRevision: row.registrationRevision, nameAuthorityRevision: row.nameAuthorityRevision,
    },
  });
  if (finished.completed) {
    processEpochAfter = finished.processEpoch;
    registrationRevisionAfter = finished.registrationRevision;
    log(`same-op spec recovery: committed registrationRevision=${registrationRevisionAfter} processEpoch=${processEpochAfter}`);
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

  log(`✓ gate ${key} reopened at generation=${reopenedAtGeneration}, processEpoch=${processEpochAfter}, registrationRevision=${registrationRevisionAfter}; family revoked this attempt (${revoked.length}), verify-evicted this attempt (${evicted.length}), durable verified ${cursor.verified.length}/${boundHolders.length}, cursor cleanup ${repairCursorCleanup}`);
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
    liveness, familyRows: rows.length, revoked, evicted,
    holders: boundHolders,
    holdersVerifiedBeforeAttempt,
    holdersVerifiedThisAttempt: evicted,
    holdersRemaining,
    repairCursorCleanup,
    reopenedAtGeneration,
  };
}
