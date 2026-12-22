/**
 * Attachment attempts (`artifacts` revision 4): an artifact addressed to one peer, carried by a direct
 * message or a Session turn, and readable only by the attempt's two ends.
 *
 *  - `attach-begin {digest, to, scope}` opens a `pending` attempt for a digest the caller holds.
 *  - `attach-accept {attemptId, statement}` moves it to `accepted` on a statement signed by a key the
 *    space trusts for the scope's role (`dm-send` or `turn-admit`, `artifact-attesters.ts`).
 *  - `attach-cancel {attemptId}` withdraws it, for its `from`, and for its `to` on a turn attempt.
 *  - `attach-state {attemptIds}` tells the sender what became of each attempt it opened, from the stored
 *    attempt and its expiry alone. An ended attempt's row is deleted after a retention period
 *    (`artifact-sweep.ts`), and its id then reads `refused`, as an id that never existed does.
 *  - `fetch-begin` and `fetch-chunk` with `{attempt}` read an accepted attempt's bytes.
 *
 * Every read re-checks, with no cache: the attempt is `accepted` and unexpired; the caller fenced as
 * current is its `from` or `to`; both recorded lifecycles are still current; the key that accepted it
 * is still named in `attest.<role>` and its anchor resolves and is not revoked; for a turn attempt both
 * ends share one owner. Every refusal of an attempt command the caller is not entitled to is one
 * collapsed tuple with no details, whether or not the attempt exists.
 *
 * A lookup that fails is not a refusal. `attach-accept`, `attach-cancel` and `attach-state` answer it
 * `unavailable` with `not-executed`, before any write: it says nothing about the attempt or the caller,
 * and the attempt stays as it was. A read by attempt still answers its one refusal.
 *
 * An accepted attempt holds its bytes the way a channel attachment does: a hold row under the holder
 * name `=a.<attemptId>` with its digest-index row, so the sweeps keep the bytes while it is live. The
 * hold is written before the attempt moves to `accepted`, and removed after it ends.
 *
 * Bounds: a sender holds at most {@link ARTIFACT_ATTEMPT_MAX_PENDING} pending attempts and
 * {@link ARTIFACT_ATTEMPT_MAX_OPEN} open ones. They are counted from one sender row per attempt,
 * `=s.<owner>.<actor>.<uid>.<attemptId>`, carrying the time until which it counts.
 */
import { createHash, randomBytes } from "node:crypto";
import type { KV } from "@nats-io/kv";
import {
  ARTIFACT_ATTEMPT_ACCEPTED_TTL_MS, ARTIFACT_ATTEMPT_MAX_OPEN, ARTIFACT_ATTEMPT_MAX_PENDING, ARTIFACT_ATTEMPT_PENDING_TTL_MS,
  ARTIFACTS_ATTEMPT_FETCH_REFUSAL, ARTIFACTS_ATTESTER_ABSENT_DETAIL, ARTIFACTS_REQUEST_BINDING_ABSENT_DETAIL, canonicalJson, EpEnvelopeError, liveKvEntries, verifyArtifactSignature,
  type ArtifactAttemptEnd, type ArtifactAttemptScope, type ArtifactAttemptState, type ArtifactAttemptStatement, type ArtifactAttesterRole,
  type ArtifactsAttachAcceptInput, type ArtifactsAttachBeginInput, type ArtifactsAttachBeginOutput, type ArtifactsAttachCancelInput,
  type ArtifactsAttachStateInput, type ArtifactsAttachStateOutput, type ArtifactStoreSpace, type EpCaller, type EpServeContext,
} from "@cotal-ai/core";
import type { ArtifactIndex, AttemptRow, Caller, WriteGuard } from "./artifact-index.js";
import { attemptId as validAttemptId, attemptSenderFilter, attemptSenderKey } from "./artifact-keys.js";
import { trustedAnchor, trustedKeyIds, type RecordRead } from "./artifact-attesters.js";
import type { ServeScope } from "./endpoint-bind.js";
import { writeFence, type DigestLocks } from "./artifact-verbs.js";

const notExecuted = (code: "permission-denied" | "failed-precondition" | "resource-exhausted" | "unavailable", message: string, details?: { kind: string; [k: string]: unknown }[]): EpEnvelopeError =>
  new EpEnvelopeError(code, message, details, "not-executed");

/** The one refusal of each attempt command, built fresh with no details. */
export const ATTEMPT_REFUSALS = Object.freeze({
  begin: "attach-begin: not authorized for that attempt",
  accept: "attach-accept: not authorized for that attempt",
  cancel: "attach-cancel: not authorized for that attempt",
  fetch: ARTIFACTS_ATTEMPT_FETCH_REFUSAL,
});
const refused = (message: string) => notExecuted("permission-denied", message);
/** A lookup that did not answer, before any write of the command. */
const unanswered = (command: string, what: string) => notExecuted("unavailable", `${command}: ${what} could not be read right now; retry`);

/** How far a statement's signing time may sit before the attempt it names was opened. */
const STATEMENT_SKEW_MS = 60 * 1000;

/** The role whose attester accepts an attempt of `scope`. */
export function roleOf(scope: ArtifactAttemptScope): ArtifactAttesterRole {
  return "dm" in scope ? "dm-send" : "turn-admit";
}

/** What the attempt handlers need from the bound endpoint. */
export interface AttemptDeps {
  space: string;
  stores: () => { index: ArtifactIndex; objects: ArtifactStoreSpace; scan?: KV } | undefined;
  fenceCaller: (caller: EpCaller, command: string) => Promise<Caller>;
  /** The live lifecycle of a principal by its ACL row: `undefined` when it has none. Throws when the
   *  row cannot be read or two live lifecycles hold the alias. */
  currentLifecycle: (owner: string, actor: string) => Promise<string | undefined>;
  /** A leader-served read of one key of the space's records bucket. */
  readRecord: RecordRead;
  /** On a direct store, the kept object's epoch the caller's possession must name. */
  direct: () => boolean;
  locks: DigestLocks;
  now?: () => number;
}

const sameEnd = (a: ArtifactAttemptEnd, b: { owner: string; actor: string; uid?: string; lifecycleUid?: string }) =>
  a.owner === b.owner && a.actor === b.actor && a.lifecycleUid === (b.uid ?? b.lifecycleUid);

/** The SHA-256 of a statement's canonical form, the identity of the statement an attempt accepted. */
function statementDigest(statement: ArtifactAttemptStatement): string {
  return `sha256:${createHash("sha256").update(canonicalJson(statement as unknown as Record<string, unknown>)).digest("hex")}`;
}

/** The state an attempt reads as at `now`, before any lifecycle or byte check. */
function stateAt(row: AttemptRow, now: number): AttemptRow["state"] {
  if ((row.state === "pending" || row.state === "accepted") && row.expiresAt <= now) return "lapsed";
  return row.state;
}

/** The attempt handlers for one serving generation. */
export class AttemptVerbs {
  constructor(private readonly deps: AttemptDeps) {}

  private now(): number { return this.deps.now?.() ?? Date.now(); }

  private stores(command: string) {
    const s = this.deps.stores();
    if (s === undefined) throw notExecuted("unavailable", `${command}: the artifacts store connection is not open; retry`);
    return s;
  }

  /** The caller, fenced as current. A caller that is not the current lifecycle gets `denied`; a lookup
   *  that could not decide it is `unavailable`. */
  private async callerOf(sctx: EpServeContext, command: string, denied: string): Promise<Caller> {
    try { return await this.deps.fenceCaller(sctx.subject.caller, command); }
    catch (e) {
      if (e instanceof EpEnvelopeError && e.code === "permission-denied") throw refused(denied);
      throw e instanceof EpEnvelopeError ? notExecuted("unavailable", e.message) : unanswered(command, "your read ACL");
    }
  }

  /** The attempt's row, `undefined` when there is none. A read that fails is `unavailable`. */
  private async rowOf(index: ArtifactIndex, command: string, id: string) {
    try { return await index.readAttempt(id); }
    catch { throw unanswered(command, "the attempt"); }
  }

  /** Whether both recorded lifecycles are still the current ones. Throws when either cannot be read. */
  private async bothCurrent(row: AttemptRow): Promise<boolean> {
    const [from, to] = await Promise.all([
      this.deps.currentLifecycle(row.from.owner, row.from.actor),
      this.deps.currentLifecycle(row.to.owner, row.to.actor),
    ]);
    return from === row.from.lifecycleUid && to === row.to.lifecycleUid;
  }

  /** Whether the attempt's bytes are still the object it was opened on. */
  private async bytesLive(objects: ArtifactStoreSpace, row: AttemptRow) {
    const record = await objects.stat(row.digest);
    if (record === undefined) return undefined;
    if (row.epoch !== undefined && record.epoch !== row.epoch) return undefined;
    return record;
  }

  /** `attach-begin`: a pending attempt for a digest the caller holds. */
  begin = (scope: ServeScope) => async (sctx: EpServeContext): Promise<ArtifactsAttachBeginOutput> => {
    const args = sctx.request.args as unknown as ArtifactsAttachBeginInput;
    let caller: Caller;
    try { caller = await this.deps.fenceCaller(sctx.subject.caller, "attach-begin"); }
    catch { throw refused(ATTEMPT_REFUSALS.begin); }
    // A reply attempt's recipient comes only from an attestation of the request it answers, and this
    // space issues none: refused before anything is read or written, never with an endpoint-named `to`.
    if (!("to" in args))
      throw notExecuted("failed-precondition", "attach-begin: this space cannot attest the request a reply answers, so it admits no reply attempt",
        [{ kind: ARTIFACTS_REQUEST_BINDING_ABSENT_DETAIL }]);
    const { index, objects, scan } = this.stores("attach-begin");
    const to = args.to, attemptScope = args.scope;
    // A turn is given by its seat's own owner; a DM or turn never names its own sender.
    if (to.owner === caller.owner && to.actor === caller.actor) throw refused(ATTEMPT_REFUSALS.begin);
    if ("turn" in attemptScope && to.owner !== caller.owner) throw refused(ATTEMPT_REFUSALS.begin);
    let current: string | undefined;
    try { current = await this.deps.currentLifecycle(to.owner, to.actor); } catch { throw refused(ATTEMPT_REFUSALS.begin); }
    if (current !== to.lifecycleUid) throw refused(ATTEMPT_REFUSALS.begin);
    const possession = await index.readPossession(args.digest, caller);
    if (possession === undefined) throw refused(ATTEMPT_REFUSALS.begin);
    const record = await objects.stat(args.digest);
    if (record === undefined) throw refused(ATTEMPT_REFUSALS.begin);
    if (record.epoch !== undefined && (possession.value as { pointerEpoch?: string }).pointerEpoch !== record.epoch) throw refused(ATTEMPT_REFUSALS.begin);
    if (this.deps.direct() && record.epoch === undefined) throw refused(ATTEMPT_REFUSALS.begin);
    const role = roleOf(attemptScope);
    if ((await trustedKeyIds(this.deps.readRecord, role)).length === 0)
      throw notExecuted("failed-precondition", `attach-begin: the space trusts no ${role} attester, so a ${"dm" in attemptScope ? "dm" : "turn"} attempt could never be accepted`,
        [{ kind: ARTIFACTS_ATTESTER_ABSENT_DETAIL, scope: "dm" in attemptScope ? "dm" : "turn" }]);
    if (scan === undefined) throw notExecuted("unavailable", "attach-begin: the artifacts store connection is not open; retry");
    const now = this.now();
    let pending = 0, open = 0;
    for (const e of await liveKvEntries(scan, attemptSenderFilter(caller))) {
      let v: { pendingUntil?: number; openUntil?: number };
      try { v = e.json(); } catch { continue; }
      if (typeof v.pendingUntil === "number" && v.pendingUntil > now) pending++;
      if (typeof v.openUntil === "number" && v.openUntil > now) open++;
    }
    if (pending >= ARTIFACT_ATTEMPT_MAX_PENDING || open >= ARTIFACT_ATTEMPT_MAX_OPEN)
      throw notExecuted("resource-exhausted", `attach-begin: you hold ${pending} pending and ${open} open attempts; the bound is ${ARTIFACT_ATTEMPT_MAX_PENDING} pending and ${ARTIFACT_ATTEMPT_MAX_OPEN} open`);
    const fence = writeFence(scope);
    const attemptId = randomBytes(16).toString("base64url");
    const row: AttemptRow = {
      v: 1, attemptId,
      from: { owner: caller.owner, actor: caller.actor, lifecycleUid: caller.uid },
      to: { owner: to.owner, actor: to.actor, lifecycleUid: to.lifecycleUid },
      scope: attemptScope, digest: args.digest,
      ...(record.epoch !== undefined ? { epoch: record.epoch } : {}),
      name: possession.value.name, mediaType: possession.value.mediaType, size: possession.value.size,
      state: "pending", createdAt: now, expiresAt: now + ARTIFACT_ATTEMPT_PENDING_TTL_MS,
    };
    // The sender row first, so a crash after it over-counts only the caller's own bound.
    await index.writeAttemptSender(attemptSenderKey(caller, attemptId), { pendingUntil: row.expiresAt, openUntil: row.expiresAt }, fence.guard);
    if (!(await index.createAttempt(row, fence.guard)))
      throw new EpEnvelopeError("internal", "attach-begin: a fresh attempt id was already taken; open the attempt again", undefined, "unknown");
    fence.reply("the attach-begin reply");
    return { attemptId };
  };

  /** `attach-accept`: the sender presents the attester's statement. */
  accept = (scope: ServeScope) => async (sctx: EpServeContext): Promise<Record<string, never>> => {
    const args = sctx.request.args as unknown as ArtifactsAttachAcceptInput;
    const caller = await this.callerOf(sctx, "attach-accept", ATTEMPT_REFUSALS.accept);
    const { index, objects } = this.stores("attach-accept");
    const id = args.attemptId, statement = args.statement;
    const found = await this.rowOf(index, "attach-accept", id);
    if (found === undefined || !sameEnd(found.value.from, caller)) throw refused(ATTEMPT_REFUSALS.accept);
    const digest = statementDigest(statement);
    const now = this.now();
    if (found.value.state === "accepted") {
      if (found.value.statementDigest === digest && stateAt(found.value, now) === "accepted") return {};
      throw refused(ATTEMPT_REFUSALS.accept);
    }
    if (stateAt(found.value, now) !== "pending") throw refused(ATTEMPT_REFUSALS.accept);
    const row = found.value;
    if (!(await this.statementHolds(row, statement, now))) throw refused(ATTEMPT_REFUSALS.accept);
    let current: boolean;
    try { current = await this.bothCurrent(row); } catch { throw unanswered("attach-accept", "an end of that attempt"); }
    if (!current) throw refused(ATTEMPT_REFUSALS.accept);
    const fence = writeFence(scope);
    await this.deps.locks.run(row.digest, async () => {
      // The bytes the attempt was opened on, still live: a hold never lands on swept bytes.
      let bytes: Awaited<ReturnType<AttemptVerbs["bytesLive"]>>;
      try { bytes = await this.bytesLive(objects, row); } catch { throw unanswered("attach-accept", "the artifact"); }
      if (bytes === undefined) throw refused(ATTEMPT_REFUSALS.accept);
      const expiresAt = now + ARTIFACT_ATTEMPT_ACCEPTED_TTL_MS;
      const accepted: AttemptRow = { ...row, state: "accepted", acceptedBy: { keyId: statement.signer.keyId, at: statement.ts }, acceptedAt: now, statementDigest: digest, expiresAt };
      await index.writeHold(accepted, expiresAt, fence.guard);
      // On a direct store a removal claims the kept pointer before it deletes anything, so the bytes
      // are read again after the hold: a claim that landed meanwhile rolls the hold back.
      if (row.epoch !== undefined && (await this.bytesLive(objects, row)) === undefined) {
        await index.removeHold(row.attemptId, row.digest, fence.guard);
        throw refused(ATTEMPT_REFUSALS.accept);
      }
      if (!(await index.moveAttempt(accepted, found.revision, fence.guard))) {
        const again = await index.readAttempt(id);
        if (again?.value.state === "accepted" && again.value.statementDigest === digest) return;
        await index.removeHold(row.attemptId, row.digest, fence.guard);
        throw refused(ATTEMPT_REFUSALS.accept);
      }
      await index.writeAttemptSender(attemptSenderKey(caller, id), { openUntil: expiresAt }, fence.guard);
    });
    fence.reply("the attach-accept reply");
    return {};
  };

  /** Whether `statement` accepts `row`: its claims are the attempt's, and its signer is a key the
   *  space trusts for the attempt's role now, whose signature verifies. Throws `unavailable` when a
   *  record of that trust could not be read; a deleted or unreadable-as-JSON record is no trust. */
  private async statementHolds(row: AttemptRow, statement: ArtifactAttemptStatement, now: number): Promise<boolean> {
    const role = roleOf(row.scope);
    if (statement.type !== (role === "dm-send" ? "dm-accept" : "turn-admit")) return false;
    if (statement.attemptId !== row.attemptId || statement.space !== this.deps.space) return false;
    if (!sameEnd(row.from, statement.from) || !sameEnd(row.to, statement.to)) return false;
    if ("turn" in row.scope && (statement.type !== "turn-admit" || statement.runtimeId !== row.scope.turn.runtimeId)) return false;
    if (statement.ts > now || statement.ts < row.createdAt - STATEMENT_SKEW_MS) return false;
    // The record reader refuses a deletion marker and a value that does not decode with its own error;
    // any other throw is a read that did not answer.
    let unread = false;
    const read: RecordRead = async (key) => {
      try { return await this.deps.readRecord(key); }
      catch (e) { if (!(e instanceof EpEnvelopeError)) unread = true; throw e; }
    };
    try {
      const anchor = await trustedAnchor(read, role, statement.signer.keyId, statement.ts);
      verifyArtifactSignature(statement as unknown as Record<string, unknown>, anchor);
      return true;
    } catch {
      if (unread) throw unanswered("attach-accept", "the space's trust in the signer");
      return false;
    }
  }

  /** `attach-cancel`: only ever removes access. */
  cancel = (scope: ServeScope) => async (sctx: EpServeContext): Promise<Record<string, never>> => {
    const args = sctx.request.args as unknown as ArtifactsAttachCancelInput;
    const caller = await this.callerOf(sctx, "attach-cancel", ATTEMPT_REFUSALS.cancel);
    const { index } = this.stores("attach-cancel");
    const fence = writeFence(scope);
    for (let attempt = 0; attempt < 4; attempt++) {
      // Read before the first move, or after a move that lost its compare-and-set and wrote nothing.
      const found = await this.rowOf(index, "attach-cancel", args.attemptId);
      if (found === undefined) throw refused(ATTEMPT_REFUSALS.cancel);
      const row = found.value;
      const mayCancel = sameEnd(row.from, caller) || ("turn" in row.scope && sameEnd(row.to, caller));
      if (!mayCancel) throw refused(ATTEMPT_REFUSALS.cancel);
      if (row.state === "cancelled" || row.state === "lapsed") { fence.reply("the attach-cancel reply"); return {}; }
      const ended: AttemptRow = { ...row, state: "cancelled", endedAt: this.now() };
      if (!(await index.moveAttempt(ended, found.revision, fence.guard))) continue;
      await this.release(index, row, fence.guard);
      fence.reply("the attach-cancel reply");
      return {};
    }
    throw new EpEnvelopeError("unavailable", "attach-cancel: the attempt kept changing underneath the cancel; cancel it again", undefined, "unknown");
  };

  /** After an attempt ended: its hold and its sender row go. */
  private async release(index: ArtifactIndex, row: AttemptRow, guard: WriteGuard): Promise<void> {
    if (row.state === "accepted") await index.removeHold(row.attemptId, row.digest, guard);
    await index.deleteAttemptSender(attemptSenderKey({ owner: row.from.owner, actor: row.from.actor, uid: row.from.lifecycleUid }, row.attemptId), guard);
  }

  /** `attach-state`: one entry per id; the attempt's state only for its own sender. It never depends on
   *  whether an end is current or the bytes are live: those decide a read, not the attempt's state. */
  state = (scope: ServeScope) => async (sctx: EpServeContext): Promise<ArtifactsAttachStateOutput> => {
    const args = sctx.request.args as unknown as ArtifactsAttachStateInput;
    const caller = await this.callerOf(sctx, "attach-state", "attach-state: not authorized");
    const { index } = this.stores("attach-state");
    const now = this.now();
    const states: ArtifactAttemptState[] = [];
    for (const id of args.attemptIds) {
      const found = await this.rowOf(index, "attach-state", id);
      states.push(found === undefined || !sameEnd(found.value.from, caller) ? "refused" : stateAt(found.value, now));
    }
    scope.fence.check(scope.generation, "the attach-state reply");
    return { states };
  };

  /** The read gate of `fetch-begin` and `fetch-chunk` by attempt, run in full on every call. Returns
   *  the attempt and the stored object it reads. */
  async fetchGate(sctx: EpServeContext, command: string, id: string) {
    const refusal = () => refused(ATTEMPT_REFUSALS.fetch);
    let caller: Caller;
    try { caller = await this.deps.fenceCaller(sctx.subject.caller, command); } catch { throw refusal(); }
    const { index, objects } = this.stores(command);
    let found: Awaited<ReturnType<ArtifactIndex["readAttempt"]>>;
    try { found = await index.readAttempt(validAttemptId(id)); } catch { throw refusal(); }
    if (found === undefined) throw refusal();
    const row = found.value;
    const now = this.now();
    if (stateAt(row, now) !== "accepted" || row.acceptedBy === undefined) throw refusal();
    if (!sameEnd(row.from, caller) && !sameEnd(row.to, caller)) throw refusal();
    if ("turn" in row.scope && row.from.owner !== row.to.owner) throw refusal();
    let current: boolean;
    try { current = await this.bothCurrent(row); } catch { throw refusal(); }
    if (!current) throw refusal();
    // The anchor's window bound the signing act; its revocation and the space's record bind every read.
    try { await trustedAnchor(this.deps.readRecord, roleOf(row.scope), row.acceptedBy.keyId, row.acceptedBy.at); } catch { throw refusal(); }
    const record = await this.bytesLive(objects, row);
    if (record === undefined) throw refusal();
    return { row, meta: record, objects };
  }
}
