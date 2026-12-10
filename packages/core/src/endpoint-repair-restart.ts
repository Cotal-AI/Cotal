/**
 * An attributed repair restarts after a lost pin (SPEC 13.1). A lost pin on a fence, or a lost CAS on the
 * repair cursor, means a write of the frozen op landed, so the attempt's decision is void. The repair
 * re-reads the gate and starts again from a fresh read only while its own claim is still the gate's
 * claim; under any other claim it stops at once and never re-claims.
 */
import { epgateKey, parseEndpointGate } from "./lifecycle-state.js";
import { RepairCursorConflict } from "./endpoint-serve-kv.js";
import { GateReconcileRefused } from "./endpoint-reconcile-refused.js";
import { reconcileEndpointGate, type GateReconcileReport } from "./endpoint-reconcile.js";
import type { AttributedRepair } from "./endpoint-repair-proof.js";

/** The most attempts one attributed repair makes, its first included. */
export const ATTRIBUTED_REPAIR_ATTEMPTS = 3;

/** Seconds of executor lifetime kept in hand past an attempt's expected length, as the push guard keeps. */
const EXECUTOR_MARGIN_SEC = 5;

type ReconcileOptions = Parameters<typeof reconcileEndpointGate>[0];

const restartable = (e: unknown): boolean =>
  e instanceof RepairCursorConflict || (e instanceof GateReconcileRefused && (e.condition === "pin-lost" || e.cause instanceof RepairCursorConflict));

/** Run the attributed repair, restarting after a lost pin while this repair's claim stands, at most
 *  {@link ATTRIBUTED_REPAIR_ATTEMPTS} times. An attempt is started only when the repair's executor has
 *  the last attempt's length plus a margin left, so the repair refuses before its executor ends. */
export async function reconcileAttributedFreeze(opts: ReconcileOptions & { attributedRepair: AttributedRepair }): Promise<GateReconcileReport> {
  const { kv, endpoint, instanceId, attributedRepair: repair, log } = opts;
  const key = epgateKey(endpoint, instanceId);
  for (let attempt = 1; ; attempt++) {
    const started = Date.now();
    try {
      return await reconcileEndpointGate(opts);
    } catch (e) {
      // A later attempt follows an earlier one's writes, so its refusal cannot say nothing was written.
      if (!restartable(e)) throw attempt > 1 && e instanceof GateReconcileRefused && e.nothingWritten ? new GateReconcileRefused(e.condition, e.message, e.eligibleAt) : e;
      const cause = (e as Error).message;
      const entry = await kv.get(key);
      const row = entry && entry.operation === "PUT" ? parseEndpointGate(entry.value, key) : undefined;
      if (!row || row.state !== "frozen")
        throw new GateReconcileRefused("not-frozen", `the gate at ${key} is ${row?.state ?? "absent"} after this repair's lost pin; nothing to repair (${cause})`);
      const claim = row.op.kind === "registration" ? row.op.repairClaim : undefined;
      if (claim?.repairId !== repair.repairId || claim.executor.key !== repair.executor.key)
        throw new GateReconcileRefused("raced", `the gate at ${key} is no longer claimed by repair ${repair.repairId} after its lost pin, so it stops without re-claiming; nothing more was written (${cause})`);
      if (attempt >= ATTRIBUTED_REPAIR_ATTEMPTS)
        throw new GateReconcileRefused("pin-lost", `the frozen op kept landing writes: ${attempt} attempts each lost a pin; the gate stays frozen under this repair's claim (${cause})`);
      const needSec = Math.ceil((Date.now() - started) / 1000) + EXECUTOR_MARGIN_SEC;
      if (Math.floor(Date.now() / 1000) + needSec >= repair.executor.exp)
        throw new GateReconcileRefused("pin-lost", `the repair's executor ends before another attempt could finish (it needs about ${needSec} s), so it stops after ${attempt} attempt(s); the gate stays frozen (${cause})`);
      log(`attributed repair ${repair.repairId}: attempt ${attempt} lost a pin (${cause}); restarting from a fresh read, attempt ${attempt + 1} of ${ATTRIBUTED_REPAIR_ATTEMPTS}`);
    }
  }
}
