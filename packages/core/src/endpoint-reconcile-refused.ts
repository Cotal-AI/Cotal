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
  | "raced"
  /** An attributed freeze's executor is not yet past its expiry by the broker's clock (SPEC 13.1). */
  | "not-yet-eligible"
  /** An attributed freeze reached a repair that does not prove its executor finished, or the reverse. */
  | "attribution-mismatch"
  /** The spec advanced past the gate, and the frozen op did not write it. */
  | "spec-advanced"
  /** A revision-pinned write of the repair lost its pin; it starts again from a fresh read. */
  | "pin-lost";

/** A refusal, carrying the condition as DATA rather than only as prose. `eligibleAt` (Unix ms) is set
 *  when the refusal clears on its own at a known time. `nothingWritten` marks a refusal of a condition
 *  that can also come after a write (`raced`) where this one came before any. */
export class GateReconcileRefused extends Error {
  constructor(
    readonly condition: GateReconcileCondition,
    message: string,
    readonly eligibleAt?: number,
    readonly nothingWritten?: true,
  ) {
    super(message);
    this.name = "GateReconcileRefused";
  }
}
