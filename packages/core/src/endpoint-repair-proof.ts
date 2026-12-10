/**
 * The proof an attributed daemon-endpoint freeze needs before a repair may claim it (SPEC 13.1).
 *
 * The freeze-holder of a daemon-served endpoint is the serving daemon, live for as long as the daemon
 * runs, so the holder-gone precondition never passes while it serves. For a freeze that records its
 * registration executor, the precondition is instead that the executor credential can send nothing
 * more, and that the holder holds nothing the repair leaves valid. All of it comes from ONE complete,
 * single-server-proven sweep of the space account's connections:
 *  - the broker's clock (`provenServerNow`) is past the executor's `exp` plus the skew margin;
 *  - no connection is attributed to the executor's principal, and none authenticates with its key,
 *    under any principal or none;
 *  - every connection row carries a readable user key;
 *  - every live connection of the serving principal is on a key the repair will push to the account
 *    claim: a key of the planned set that the push does not prune as spent.
 * A gate that already carries a repair claim is re-claimed only on the same proof for that claim's
 * executor. Nothing here writes; any failure refuses before the repair mutates anything.
 */
import type { KV } from "@nats-io/kv";
import type { LivenessSweep } from "./evict.js";
import { epgateKey, parseEndpointGate, type EndpointGateRow, type GateOpExecutor } from "./lifecycle-state.js";
import { brokerRevocationPlan, SKEW_MARGIN_SEC, type EpServeLedgerRow, type RecoveredLegacyKey } from "./endpoint-service.js";
import { claimFrozenRegistration } from "./endpoint-serve-kv.js";
import type { SpecStream } from "./frozen-spec-outcome.js";
import { GateReconcileRefused } from "./endpoint-reconcile-refused.js";

/** What proves an attributed freeze finished: one complete sweep of the space account's connections
 *  (CONNZ with `auth: true`), and the keys the push will prune as spent at the broker's clock, by the same
 *  rule the push uses. */
export interface AttributedRepairEvidence {
  sweep: () => Promise<LivenessSweep>;
  spentKeys: (keys: readonly string[], serverNow: number) => Promise<ReadonlySet<string>>;
}

/** The facts of one freeze the proof checks: its executor, the serving principal, the planned keys,
 *  whether a broker step is composed, and any repair claim the gate already carries. */
export interface AttributedRepairFacts {
  executor: GateOpExecutor;
  holder: string;
  planned: readonly string[];
  composed: boolean;
  prior?: { repairId: string; executor: GateOpExecutor };
}

const iso = (sec: number) => new Date(sec * 1000).toISOString();

/** Refuse unless the sweep is complete, single-server-proven and carries the broker's clock. */
function provenNow(sweep: LivenessSweep): number {
  if (!sweep.sweepComplete || !sweep.singleServerProven)
    throw new GateReconcileRefused("holder-unknown", `the connection sweep is ${sweep.sweepComplete ? "not single-server-proven" : "incomplete"}, so the frozen registration's executor cannot be proven finished; nothing was written`);
  if (sweep.provenServerNow === undefined)
    throw new GateReconcileRefused("liveness-unestablishable", "the broker's clock could not be read from the connection sweep, so the frozen registration's executor cannot be proven expired; nothing was written");
  for (const c of sweep.conns)
    if (c.userNkey === undefined)
      throw new GateReconcileRefused("liveness-unestablishable", `the sweep shows a connection whose key it cannot read (cid ${c.cid}); nothing was written`);
  return sweep.provenServerNow;
}

/** One recorded executor is finished: past `exp + SKEW_MARGIN_SEC` by the broker's clock, and neither
 *  its principal nor its key holds any connection. */
function assertExecutorFinished(sweep: LivenessSweep, now: number, executor: GateOpExecutor, what: string): void {
  const eligible = executor.exp + SKEW_MARGIN_SEC;
  if (now <= eligible)
    throw new GateReconcileRefused("not-yet-eligible",
      `${what} ${executor.principal} expires at ${iso(executor.exp)}; the repair is not yet eligible until ${iso(eligible + 1)} by the broker's clock (now ${iso(now)}); nothing was written`,
      (eligible + 1) * 1000);
  const onPrincipal = sweep.conns.filter((c) => c.principal === executor.principal);
  if (onPrincipal.length > 0)
    throw new GateReconcileRefused("holder-alive", `${what} ${executor.principal} is still connected (${onPrincipal.length} connection(s)); nothing was written`);
  const onKey = sweep.conns.filter((c) => c.userNkey === executor.key);
  if (onKey.length > 0)
    throw new GateReconcileRefused("holder-alive", `a connection authenticates with ${what}'s key ${executor.key} under ${onKey.map((c) => c.principal ?? "no principal").join(", ")}; nothing was written`);
}

/** Every live connection of the serving principal is on a key the repair's push will carry. */
async function assertHolderCovered(
  sweep: LivenessSweep, now: number, holder: string, planned: readonly string[], evidence: AttributedRepairEvidence, composed: boolean,
): Promise<void> {
  const live = sweep.conns.filter((c) => c.principal === holder);
  if (live.length === 0) return;
  if (!composed)
    throw new GateReconcileRefused("holder-alive", `the serving instance ${holder} is live and this root composes no broker step, so a kicked connection could reconnect; nothing was written`);
  const spent = await evidence.spentKeys(planned, now);
  const pushed = new Set(planned.filter((k) => !spent.has(k)));
  for (const c of live) {
    if (spent.has(c.userNkey!))
      throw new GateReconcileRefused("holder-alive", `the serving instance holds a connection on a key whose revocation is spent (${c.userNkey}); nothing was written`);
    if (!pushed.has(c.userNkey!))
      throw new GateReconcileRefused("holder-alive", `the serving instance holds a connection on a key this registration did not revoke (${c.userNkey}); nothing was written`);
  }
}

/** Run every check of an attributed repair from one sweep. A prior repair claim is re-claimed only when
 *  its own executor is proven finished the same way. Returns the broker's clock in Unix seconds. */
export async function proveAttributedRepair(evidence: AttributedRepairEvidence, facts: AttributedRepairFacts): Promise<number> {
  const sweep = await evidence.sweep();
  const now = provenNow(sweep);
  assertExecutorFinished(sweep, now, facts.executor, "the frozen registration's executor");
  if (facts.prior) assertExecutorFinished(sweep, now, facts.prior.executor, `the prior repair ${facts.prior.repairId}'s executor`);
  await assertHolderCovered(sweep, now, facts.holder, facts.planned, evidence, facts.composed);
  return now;
}

/** The repair's own side of an attributed repair: the evidence, and the executor and claim token it
 *  records on the gate. */
export interface AttributedRepair extends AttributedRepairEvidence {
  executor: GateOpExecutor;
  repairId: string;
  /** The records stream the repair reads the spec through and writes its fences on. */
  stream: SpecStream;
}

/** Prove an attributed freeze finished and claim it for this repair (SPEC 13.1), before any other
 *  write. The superseded key set is planned read-only from the family's ledger rows, as the broker step
 *  will plan it. A claim this repair already holds (a retry after a lost pin) is kept, not re-proven.
 *  Returns the op token (the freeze's own revision) and the gate token the reopen is pinned to. */
export async function claimAttributedFreeze(
  kv: KV,
  args: {
    endpoint: string; instanceId: string; row: EndpointGateRow; revision: number; repair: AttributedRepair | undefined;
    enumerate: () => Promise<EpServeLedgerRow[]> | EpServeLedgerRow[];
    composed: boolean;
    recoverLegacyKey?: (row: EpServeLedgerRow) => Promise<RecoveredLegacyKey | undefined> | RecoveredLegacyKey | undefined;
    log: (line: string) => void;
  },
): Promise<{ opToken: number; gateToken: number }> {
  const { row, repair } = args;
  const op = row.op!;
  if (!op.executor || !op.intent)
    throw new GateReconcileRefused("attribution-mismatch", "the frozen registration carries no executor attribution, so it is repaired only by a restart: run `cotal down`, then `cotal up`");
  if (!repair)
    throw new GateReconcileRefused("attribution-mismatch", `the frozen registration records its executor ${op.executor.principal}; it is repaired only by the guarded daemon-endpoint repair, never by the freeze-holder-gone repair`);
  if (!args.composed)
    throw new GateReconcileRefused("broker-revocation-refused", "an attributed freeze is repaired only with a broker step, on a store that can exclude another push; nothing was written");
  const opToken = op.repairClaim?.freezeToken ?? args.revision;
  const ours = op.repairClaim?.repairId === repair.repairId && op.repairClaim.executor.key === repair.executor.key;
  const plan = await brokerRevocationPlan(await args.enumerate(), args.recoverLegacyKey).catch((e: unknown) => {
    throw new GateReconcileRefused("broker-revocation-refused", `the superseded family could not be planned: ${(e as Error)?.message ?? String(e)}; nothing was written`);
  });
  const now = await proveAttributedRepair(repair, {
    executor: op.executor, holder: row.principal, planned: plan.keys.map((k) => k.key), composed: true,
    ...(op.repairClaim && !ours ? { prior: op.repairClaim } : {}),
  });
  args.log(`attributed freeze: executor ${op.executor.principal} finished (broker clock ${iso(now)}); ${plan.keys.length} planned key(s)`);
  if (ours) return { opToken, gateToken: args.revision };
  const gateToken = await claimFrozenRegistration(kv, {
    endpoint: args.endpoint, instanceId: args.instanceId, expectedRevision: args.revision,
    claim: { repairId: repair.repairId, freezeToken: opToken, executor: repair.executor },
  });
  if (gateToken === null) {
    const key = epgateKey(args.endpoint, args.instanceId);
    const latest = await kv.get(key);
    if (latest?.operation === "PUT" && parseEndpointGate(latest.value, key).state === "open")
      throw new GateReconcileRefused("not-frozen", `the gate at ${key} reopened before this repair could claim it; nothing to repair`);
    throw new GateReconcileRefused("raced", `another repair claimed the gate at ${key} first; nothing was written`, undefined, true);
  }
  args.log(`attributed freeze: claimed by repair ${repair.repairId} at gate revision ${gateToken}`);
  return { opToken, gateToken };
}
