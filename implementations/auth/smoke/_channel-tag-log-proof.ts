import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import type { TagPrerequisiteGenerations } from "../src/channel-tag-staging.js";
import { logDigest } from "../src/channel-tag-log-records.js";
import type { RequestLogAuthority, RequestLogCut, RequestLogLimits, RequestLogPlacement, RequestLogPoint, RequestLogWitness } from "../src/channel-tag-log-proof.js";
import type { RegistrationAudit } from "../src/channel-tag-store.js";

// STAND-IN: the witness remains outside the file-broker restore domain. It records facts about
// possible native positions and bytes, and never chooses a gate result.
export class FixtureWitness implements RequestLogWitness {
  private claimed: RequestLogPlacement | undefined;
  private tip: RequestLogPoint | undefined;
  private pending = new Map<string, RequestLogPoint>();
  private externalRecords = new Map<string, { seq: number; digest: string }>();
  private drained = new Map<number, number>();
  refuseReads = false;

  snapshot() {
    return { claimed: this.claimed, tip: this.tip, pending: [...this.pending], external: [...this.externalRecords], drained: [...this.drained] };
  }

  restore(state: ReturnType<FixtureWitness["snapshot"]>) {
    this.claimed = state.claimed;
    this.tip = state.tip;
    this.pending = new Map(state.pending);
    this.externalRecords = new Map(state.external);
    this.drained = new Map(state.drained);
  }

  claim(placement: RequestLogPlacement) {
    if (this.claimed) return false;
    this.claimed = placement;
    return true;
  }

  begin(previous: RequestLogPoint | null, point: RequestLogPoint) {
    if (previous && this.externalRecords.has(previous.id) && previous.seq > (this.tip?.seq ?? 0)) return false;
    if (!this.matchesPlacement(point) || !isDeepStrictEqual(previous, this.tip ?? null) || this.pending.has(point.id)) return false;
    this.pending.set(point.id, point);
    this.drained.delete(point.seq);
    return true;
  }

  settle(point: RequestLogPoint, result: "landed" | "excluded") {
    if (!isDeepStrictEqual(this.pending.get(point.id), point)) return;
    if (result === "landed" && point.seq === (this.tip?.seq ?? 0) + 1) this.tip = point;
    this.pending.delete(point.id);
  }

  private matchesPlacement(point: RequestLogPoint) {
    return point.account === this.claimed?.account && point.space === this.claimed.space && point.incarnation === this.claimed.incarnation;
  }

  noteExternal(id: string, seq: number, body: string) { this.externalRecords.set(id, { seq, digest: logDigest(body) }); }

  external(point: RequestLogPoint, body: Uint8Array) {
    const recorded = this.externalRecords.get(point.id);
    return !!recorded && recorded.seq === point.seq && recorded.digest === logDigest(body);
  }

  certifyDrained(nextSequence: number, epoch: number) { this.drained.set(nextSequence, epoch); }
  excludes(nextSequence: number, epoch: number) { return this.drained.get(nextSequence) === epoch; }

  check(prefix: readonly RequestLogPoint[], epoch: number) {
    const tip = prefix.at(-1), previous = this.tip;
    const previousIndex = previous ? prefix.findIndex(point => point.seq === previous.seq) : -1;
    if (this.refuseReads || !tip || !this.matchesPlacement(tip) || previous && !isDeepStrictEqual(prefix[previousIndex], previous)) return false;
    if ([...this.externalRecords.values()].some(record => record.seq > tip.seq && !this.excludes(record.seq, epoch))) return false;
    if (prefix.slice(previousIndex + 1).some(point => !this.externalRecords.has(point.id) && !isDeepStrictEqual(this.pending.get(point.id), point))) return false;
    if ([...this.pending.values()].some(point => point.seq > tip.seq && !this.excludes(point.seq, epoch))) return false;
    this.tip = tip;
    for (const [id, point] of this.pending) if (point.seq <= tip.seq || this.excludes(point.seq, epoch)) this.pending.delete(id);
    return true;
  }
}

// STAND-IN: fixture time, budget and revocable owner/epoch through native acceptance.
export class RequestFixtureAuthority implements RequestLogAuthority {
  readonly witness = new FixtureWitness();
  private epoch = 1;
  private accepting = 0;
  private abandoned = new Set<string>();
  private now: number | null = 1000;
  terminalAllowed = true;
  beforeAccept?: (cut: RequestLogCut) => Promise<void>;
  generations?: () => TagPrerequisiteGenerations;
  auditHeld = true;
  heldAudit?: RegistrationAudit;
  auditCheck?: (audit: RegistrationAudit) => boolean;

  constructor(private readonly capacity: RequestLogLimits) {}

  read() { return this.now === null ? null : { epoch: this.epoch, now: this.now }; }
  setTime(now: number | null) { if (now !== this.now) { assert.equal(this.accepting, 0); this.now = now; } }
  budget(limits: RequestLogLimits) {
    const { duplicateWindow, ...allocated } = limits;
    const { duplicateWindow: expectedWindow, ...expected } = this.capacity;
    return (expectedWindow === undefined || duplicateWindow === expectedWindow) && isDeepStrictEqual(allocated, expected);
  }
  forgetOwner(owner: string) { this.abandoned.add(owner); }
  advanceEpoch() { assert.equal(this.accepting, 0); this.epoch++; }
  excludes(oldEpoch: number, epoch: number, owner: string) { return epoch === this.epoch && oldEpoch <= epoch && this.abandoned.has(owner); }

  async accept<T>(cut: RequestLogCut, append: () => Promise<T>): Promise<T | "authority"> {
    await this.beforeAccept?.(cut);
    if (cut.epoch !== this.epoch || cut.kind !== "cleanup" && (cut.at === null || cut.at !== this.now)) return "authority";
    if ((cut.kind === "terminal" || cut.kind === "save") && !this.terminalAllowed) return "authority";
    if ((cut.kind === "prepare-save" || cut.kind === "save") && !isDeepStrictEqual(cut.checked, this.generations?.())) return "authority";
    if (cut.audit && (!this.auditHeld || !validAuditCut(cut.audit) || this.auditCheck?.(cut.audit) === false
      || this.heldAudit !== undefined && !isDeepStrictEqual(cut.audit, this.heldAudit))) return "authority";
    if (cut.row && (cut.kind === "registration" || cut.kind === "prepare" || cut.kind === "prepare-save" || cut.kind === "terminal" || cut.kind === "save")
      && this.abandoned.has(cut.row.owner)) return "authority";
    this.accepting++;
    try { return await append(); }
    finally { this.accepting--; }
  }
}

function validAuditCut(audit: RegistrationAudit) {
  return Number.isSafeInteger(audit.last) && audit.last > 0 && /^[a-f0-9]{64}$/.test(audit.digest);
}
