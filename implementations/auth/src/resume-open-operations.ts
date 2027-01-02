import { enumerateOperationIntents, resumeAgentTakeover, type EvictPrincipal } from "./credential-ledger.js";
import { observeGate, readLifecycleHeadForOperation, type LifecycleRegistry } from "./lifecycle-registry.js";
import { resumeAgentRetirement, type RetirementDeps } from "./retirement-barrier.js";

/**
 * At boot, resume the operation that froze each gate (SPEC 13.1). Retirement can also stop
 * between retiring the gate and retiring the alias head. A `retiring` head prevents both minting
 * and replacement, so {@link resumeAgentRetirement} finishes that last write without repeating
 * revocation or draining. A completed operation or a successor needs no work.
 * Report failures and continue with the other intents.
 */
export async function resumeOpenOperations(reg: LifecycleRegistry, evictPrincipal: EvictPrincipal, retirement: RetirementDeps, log: (line: string) => void): Promise<void> {
  for (const it of await enumerateOperationIntents(reg)) {
    const gate = await observeGate(reg, it.lifecycleUid);
    // Owed by the gate: a freeze by THIS op is the barrier's live claim (the bar of every
    // barrier). A takeover completed under this predicate reopens the gate, so its completed
    // intent stays skipped exactly as before.
    let owed = gate !== undefined && gate.row.state === "frozen" && gate.row.op.opId === it.opId;
    // The retirement gate can be terminal while its head still needs the final write.
    // The head decides the completed cell: `retired` at this uid means the barrier's last step ran
    // (skip), and a head at ANOTHER uid means a successor already replaced the retired predecessor
    // — the op completed and is never this resume's touch. A head still `retiring` at this uid is
    // the wedged crash window, and `active` at this uid is a backward head (impossible; a head
    // never un-retires) — both resume, so the barrier either finishes the tail or refuses loud; an
    // absent head is corruption the barrier refuses loud (a head is never deleted, SPEC 13.12).
    if (!owed && it.kind === "retirement" && gate !== undefined && gate.row.state === "retired" && gate.row.op.opId === it.opId) {
      const head = await readLifecycleHeadForOperation(reg, it.owner, it.actor);
      owed = head === undefined
        || (head.mapping.lifecycleUid === it.lifecycleUid && head.mapping.state !== "retired");
    }
    if (!owed) continue;
    if (it.kind === "retirement") {
      try {
        const r = await resumeAgentRetirement(reg, it.opId, retirement);
        log(`auth-barrier: resumed retirement ${it.opId} for ${it.lifecycleUid} (${r.revokedRows} row(s) revoked, ${r.evictedPrincipals.length} principal(s) verified-evicted, ${r.drainedEndpoints.length} endpoint(s) drained, ${Object.keys(r.cleaned).length} pool(s) cleaned, ${Object.keys(r.frontiers).length} frontier stream(s))`);
      } catch (e) {
        log(`auth-barrier: resuming retirement ${it.opId} for ${it.lifecycleUid} FAILED (${e instanceof Error ? e.message : String(e)}) - the gate stays frozen and nothing mints for this alias until a resume succeeds (fail-closed)`);
      }
      continue;
    }
    try {
      const r = await resumeAgentTakeover(reg, it.opId, { evictPrincipal });
      log(`auth-barrier: resumed takeover ${it.opId} for ${it.lifecycleUid} (epoch ${r.toEpoch}, ${r.revokedRows} row(s) revoked, ${r.evictedPrincipals.length} principal(s) verified-evicted)`);
    } catch (e) {
      log(`auth-barrier: resuming takeover ${it.opId} for ${it.lifecycleUid} FAILED (${e instanceof Error ? e.message : String(e)}) - the gate stays frozen and nothing mints for this alias until a resume succeeds (fail-closed)`);
    }
  }
}
