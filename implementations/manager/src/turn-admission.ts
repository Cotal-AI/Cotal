/**
 * `admit-turn` and `release-turn` (SPEC 13.23.3, proposed): a Session turn that carries attachments,
 * handed to the seat over its admission channel and held there until its owner releases it.
 *
 * `admit-turn` hands the turn over, and when the seat answers that it holds the turn, signs one
 * `turn-admit` statement per attempt. The owner presents each with `attach-accept`, then calls
 * `release-turn`. The seat reads every attempt as their `to` and answers whether the turn is now
 * `queued` or ended `refused`.
 *
 * Each operation is recorded under the caller's principal and lifecycle, the seat's principal and
 * lifecycle, and `requestId`. A repeat never queues a second turn: it answers the recorded outcome, or
 * settles a record whose hand-off had no answer by asking the seat. The records live in this Manager's
 * memory.
 */
import {
  ARTIFACTS_ATTESTER_ABSENT_DETAIL, ARTIFACT_ATTEMPT_PENDING_TTL_MS, EpEnvelopeError, TURN_ATTEMPTS_UNREADABLE_DETAIL, signArtifact, turnDigestOf,
  type AdmissionAnswer, type AdmissionFrame, type AdmissionIdentity, type ArtifactAttemptEnd, type ArtifactTurnAdmitStatement,
  type EpCaller, type EpErrorCode, type EpErrorDetail, type TurnAdmissionPort, type TurnImage,
} from "@cotal-ai/core";

/** `admit-turn`'s input, as its contract admits it. */
export interface AdmitTurnInput {
  requestId: string;
  text: string;
  images?: TurnImage[];
  attempts: string[];
}

/** `admit-turn`'s output: the turn's id in the seat's queue and one statement per attempt, in
 *  `attempts` order. */
export interface AdmitTurnOutput {
  id: string;
  statements: ArtifactTurnAdmitStatement[];
}

/** The key this Manager signs `turn-admit` statements with: a SPEC 13.10 anchor whose role is
 *  `turn-admit`, and the host its statements name. */
export interface TurnAdmitSigner {
  readonly keyId: string;
  readonly host: { readonly id: string; readonly instanceId: string; readonly epoch: number };
  sign(input: Uint8Array): Uint8Array;
}

/** The seat a command targets: its principal and current lifecycle, its admission channel, and
 *  whether this Manager is stopping it. */
export interface AdmissionSeat {
  readonly end: ArtifactAttemptEnd;
  readonly admission?: TurnAdmissionPort;
  readonly stopping?: boolean;
}

export interface TurnAdmissionsDeps {
  /** The space the statements name. */
  readonly space: string;
  /** This Manager's `turn-admit` key, or undefined when it holds none. */
  signer(): TurnAdmitSigner | undefined;
  now(): number;
}

type Refusal = { readonly code: EpErrorCode; readonly message: string; readonly details?: EpErrorDetail[] };

/** One operation. `handing` until the seat answers; `held` once it holds the turn; `refused` when it
 *  refused it; `ended` when the seat's process is gone and the outcome cannot be known. `release`
 *  is what `release-turn` answered once the seat decided. */
interface OperationRecord {
  readonly turnDigest: string;
  readonly attempts: readonly string[];
  readonly runtimeId: string;
  readonly createdAt: number;
  state: "handing" | "held" | "refused" | "ended";
  admitted?: AdmitTurnOutput;
  refusal?: Refusal;
  release?: { readonly id: string } | { readonly refusal: Refusal };
}

const notExecuted = (code: EpErrorCode, message: string, details?: EpErrorDetail[]) => new EpEnvelopeError(code, message, details, "not-executed");
const unknownOutcome = (message: string) => new EpEnvelopeError("unavailable", message, undefined, "unknown");
const text = (e: unknown): string => String((e as Error)?.message ?? e);

/** The operation records of this Manager and the two commands over them. */
export class TurnAdmissions {
  private readonly records = new Map<string, OperationRecord>();

  constructor(private readonly deps: TurnAdmissionsDeps) {}

  /** `admit-turn` for `caller` to `seat`, which the caller is already authorized to give turns. */
  async admit(seat: AdmissionSeat, caller: EpCaller, input: AdmitTurnInput): Promise<AdmitTurnOutput> {
    const port = this.portOf(seat);
    const images = input.images ?? [];
    if (new Set(input.attempts).size !== input.attempts.length) throw notExecuted("bad-request", "admit-turn: attempts names an attempt twice");
    if (input.text === "" && images.length === 0) throw notExecuted("bad-request", "admit-turn: a turn needs text or an image");
    const signer = this.deps.signer();
    if (!signer)
      throw notExecuted("failed-precondition", "admit-turn: this Manager holds no key the space trusts for turn-admit",
        [{ kind: ARTIFACTS_ATTESTER_ABSENT_DETAIL, scope: "turn" }]);
    const identity = identityOf(caller, input.requestId);
    const turn = { text: input.text, attempts: input.attempts, ...(images.length ? { images } : {}) };
    const turnDigest = turnDigestOf(turn);
    const key = recordKey(seat.end, identity);
    this.prune();
    const found = this.records.get(key);
    if (found) {
      if (found.turnDigest !== turnDigest) throw notExecuted("conflict", `admit-turn: requestId ${input.requestId} already names another turn to this seat`);
      if (found.state === "handing") await this.settleHanding(found, seat, port, identity, signer);
      return this.admitted(found);
    }
    if (seat.stopping) throw notExecuted("unavailable", "admit-turn: the seat is stopping");
    const record: OperationRecord = { turnDigest, attempts: [...input.attempts], runtimeId: port.runtimeId, createdAt: this.deps.now(), state: "handing" };
    this.records.set(key, record);
    let answer: AdmissionAnswer;
    try {
      answer = await port.exchange({ op: "admit", identity, turn });
    } catch (e) {
      throw unknownOutcome(`admit-turn: the seat did not answer (${text(e)}); a repeat with the same requestId settles it`);
    }
    this.take(record, seat, identity, answer, signer);
    if (record.state === "refused") await this.notify(port, { op: "settled", identity });
    return this.admitted(record);
  }

  /** `release-turn` for `caller` on the turn it admitted to `seat` under `requestId`. */
  async release(seat: AdmissionSeat, caller: EpCaller, requestId: string): Promise<{ id: string }> {
    const port = this.portOf(seat);
    const identity = identityOf(caller, requestId);
    const record = this.records.get(recordKey(seat.end, identity));
    if (!record) throw notExecuted("not-found", `release-turn: requestId ${requestId} names no admit-turn of this caller to this seat`);
    if (record.state === "handing") {
      const signer = this.deps.signer();
      if (signer) await this.settleHanding(record, seat, port, identity, signer);
      if (record.state === "handing") throw unknownOutcome("release-turn: the seat has not said whether it holds the turn; repeat admit-turn with the same requestId");
    }
    if (record.release) return released(record.release);
    if (record.state === "refused") throw notExecuted("failed-precondition", `release-turn: the turn was never held: ${record.refusal!.message}`);
    if (record.state === "ended") throw unknownOutcome("release-turn: the seat's process ended, so the turn's outcome is unknown");
    let answer: AdmissionAnswer;
    try {
      answer = await port.exchange({ op: "release", identity });
    } catch (e) {
      throw unknownOutcome(`release-turn: the seat did not answer (${text(e)}); repeat release-turn`);
    }
    if (answer.runtimeId !== record.runtimeId) {
      record.state = "ended";
      throw unknownOutcome("release-turn: the seat's process ended, so the turn's outcome is unknown");
    }
    // A read that did not complete: the turn stays held and nothing is recorded.
    if ("error" in answer) throw notExecuted(answer.error.code, `release-turn: ${answer.error.message}`);
    const entry = answer.entry;
    if (entry === "none" || entry.state === "held") throw unknownOutcome("release-turn: the seat answered without deciding the turn; repeat release-turn");
    if (entry.released && entry.state !== "refused") record.release = { id: entry.id };
    else if (entry.released && entry.state === "refused") {
      const unreadable = [...(entry.unreadable ?? [])];
      record.release = { refusal: { code: "failed-precondition", message: entry.message, details: [{ kind: TURN_ATTEMPTS_UNREADABLE_DETAIL, attemptIds: unreadable }] } };
    } else {
      const how = entry.state === "refused" ? `it ended refused: ${entry.message}` : "it was cancelled";
      record.release = { refusal: { code: "failed-precondition", message: `the turn was never released; ${how}` } };
    }
    await this.notify(port, { op: "settled", identity });
    return released(record.release);
  }

  private portOf(seat: AdmissionSeat): TurnAdmissionPort {
    if (!seat.admission) throw notExecuted("unimplemented", "this seat has no admission channel, so it takes no turn with attachments");
    return seat.admission;
  }

  /** Record the seat's answer to a hand-off or a question about one. */
  private take(record: OperationRecord, seat: AdmissionSeat, identity: AdmissionIdentity, answer: AdmissionAnswer, signer: TurnAdmitSigner): void {
    if (answer.runtimeId !== record.runtimeId) {
      record.state = "ended";
      return;
    }
    if ("error" in answer) {
      record.state = "refused";
      record.refusal = { code: answer.error.code, message: answer.error.message };
      return;
    }
    const entry = answer.entry;
    if (entry === "none") {
      record.state = "refused";
      record.refusal = { code: "unavailable", message: "the turn never reached the seat's process; give it again with a new requestId" };
      return;
    }
    if (entry.state === "refused" && entry.released === undefined) {
      record.state = "refused";
      record.refusal = { code: entry.code, message: entry.message };
      return;
    }
    // The seat holds the turn, or held it: sign only for a turn that is still held or queued.
    const id = entry.id!;
    const statements = entry.state === "held" || entry.state === "queued" ? this.sign(record, seat, identity, id, signer) : [];
    record.state = "held";
    record.admitted = { id, statements };
  }

  private async settleHanding(record: OperationRecord, seat: AdmissionSeat, port: TurnAdmissionPort, identity: AdmissionIdentity, signer: TurnAdmitSigner): Promise<void> {
    if (port.runtimeId !== record.runtimeId) {
      record.state = "ended";
      return;
    }
    let answer: AdmissionAnswer;
    try {
      answer = await port.exchange({ op: "ask", identity });
    } catch {
      return;
    }
    this.take(record, seat, identity, answer, signer);
  }

  private admitted(record: OperationRecord): AdmitTurnOutput {
    switch (record.state) {
      case "held": return record.admitted!;
      case "refused": throw notExecuted(record.refusal!.code, `admit-turn: ${record.refusal!.message}`);
      case "ended": throw unknownOutcome("admit-turn: the seat's process ended before it answered, so the turn may have run; no statement is signed for it");
      case "handing": throw unknownOutcome("admit-turn: the seat has not answered; a repeat with the same requestId settles it");
    }
  }

  private sign(record: OperationRecord, seat: AdmissionSeat, identity: AdmissionIdentity, turnId: string, signer: TurnAdmitSigner): ArtifactTurnAdmitStatement[] {
    const ts = this.deps.now();
    return record.attempts.map((attemptId) => signArtifact({
      v: 1 as const, type: "turn-admit" as const, attemptId, space: this.deps.space, from: { ...identity.caller }, to: { ...seat.end },
      runtimeId: record.runtimeId, turnId, host: { ...signer.host }, turnDigest: record.turnDigest, ts, signer: { keyId: signer.keyId },
    }, signer));
  }

  /** Tell the seat the outcome is recorded. A notice that is lost leaves the entry in the seat's
   *  ledger until the seat's process ends; the outcome itself is already recorded here. */
  private async notify(port: TurnAdmissionPort, frame: AdmissionFrame): Promise<void> {
    try { await port.exchange(frame); } catch { /* the record above is the outcome */ }
  }

  /** Remove records past the pending lifetime of their attempts. A `handing` record is never removed. */
  private prune(): void {
    const before = this.deps.now() - ARTIFACT_ATTEMPT_PENDING_TTL_MS;
    for (const [key, r] of this.records) if (r.state !== "handing" && r.createdAt < before) this.records.delete(key);
  }
}

function identityOf(caller: EpCaller, requestId: string): AdmissionIdentity {
  return { caller: { owner: caller.owner, actor: caller.actor, lifecycleUid: caller.uid }, requestId };
}

/** The operation's record key: the caller's principal and lifecycle, the seat's principal and
 *  lifecycle, and `requestId`. */
function recordKey(seat: ArtifactAttemptEnd, identity: AdmissionIdentity): string {
  const { caller, requestId } = identity;
  return JSON.stringify([caller.owner, caller.actor, caller.lifecycleUid, seat.owner, seat.actor, seat.lifecycleUid, requestId]);
}

function released(outcome: NonNullable<OperationRecord["release"]>): { id: string } {
  if ("id" in outcome) return { id: outcome.id };
  throw notExecuted(outcome.refusal.code, `release-turn: ${outcome.refusal.message}`, outcome.refusal.details);
}
