/**
 * The three artifact index stores as the artifacts service reads and writes them (plan section 4,
 * security S13, S19, S20).
 *
 * Every key comes from `artifact-keys.ts`; this module takes validated digests, channels and callers,
 * never a raw key. Reads are point reads by exact key. The buckets are `allow_direct: false`, so a get
 * on a handle bound by `Kvm.open` is a leader-served `STREAM.MSG.GET` (SPEC 13.12): every read here
 * authorizes an effect, so none may be served by a follower.
 *
 * Rows:
 *  - possession `<digestToken>.<owner>.<actor>.<uid>`: `{size, name, mediaType, committedAt,
 *    reservationId}`, the commit-time metadata of that lifecycle's latest completed commit;
 *  - reservation, same key shape: `{deadline, reservationId}`, written first by every commit attempt;
 *  - attachment `<channel>.<digestToken>`: `{state, confirmerLifecycleUid, name, mediaType, size,
 *    createdAt, expiresAt, pinned}`, and its digest-index row `=d.<digestToken>.<channel>`;
 *  - attempt `=t.<attemptId>`: {@link AttemptRow}, written create-only and moved by CAS. An accepted
 *    attempt also holds its digest: a hold row shaped as an attachment row under the holder name
 *    `=a.<attemptId>`, with its digest-index row, written and removed in the same order.
 *
 * Order (S19): an attach writes the index row, then the channel row; a removal deletes the channel row,
 * then the index row. So a LIVE channel row never exists without its index row.
 *
 * Every write takes a `guard` and calls it immediately before that one publish, CAS retries and
 * rollback included, so the serve fence is checked at each actual mutation and never upstream of an
 * await (E18).
 */
import type { KV, KvEntry } from "@nats-io/kv";
import { isCasLoss } from "@cotal-ai/core";
import type { ArtifactAttemptEnd, ArtifactAttemptScope } from "@cotal-ai/core";
import { attachmentIndexKey, attachmentKey, attemptHolder, attemptKey, principalDigestKey } from "./artifact-keys.js";

export interface Caller { owner: string; actor: string; uid: string }

export interface PossessionRow { size: number; name: string; mediaType: string; committedAt: number; reservationId: string }
export interface ReservationRow { deadline: number; reservationId: string }
export interface AttachmentRow {
  state: "attached" | "expired";
  confirmerLifecycleUid: string;
  name: string;
  mediaType: string;
  size: number;
  createdAt: number;
  /** Epoch ms the attachment lapses unless pinned. For an expired tombstone, when it is deleted. */
  expiresAt: number;
  pinned: boolean;
}

/** One attachment attempt. `epoch` is the kept object's epoch the sender's possession named on a
 *  direct store, so a read serves that object and no later one of the same digest. `statementDigest` is
 *  the SHA-256 of the accepted statement's canonical form, so a repeat of that statement changes
 *  nothing and a different one is refused. */
export interface AttemptRow {
  v: 1;
  attemptId: string;
  from: ArtifactAttemptEnd;
  to: ArtifactAttemptEnd;
  scope: ArtifactAttemptScope;
  digest: string;
  epoch?: string;
  name: string;
  mediaType: string;
  size: number;
  state: "pending" | "accepted" | "cancelled" | "lapsed";
  createdAt: number;
  expiresAt: number;
  /** The key that signed the accepted statement, and the statement's signing time. */
  acceptedBy?: { keyId: string; at: number };
  acceptedAt?: number;
  statementDigest?: string;
  endedAt?: number;
}

const enc = new TextEncoder();
const json = (v: unknown): Uint8Array => enc.encode(JSON.stringify(v));

/** A live value, or `undefined` for an absent key and for a delete or purge marker (a tombstone is
 *  not a row: a deleted possession row read as present once let a confirm through). */
async function live<T>(kv: KV, key: string): Promise<{ value: T; revision: number } | undefined> {
  const e: KvEntry | null = await kv.get(key);
  if (e === null || e.operation !== "PUT") return undefined;
  try { return { value: e.json<T>(), revision: e.revision }; } catch { return undefined; }
}

/** Called immediately before one write; throws to stop it. */
export type WriteGuard = (what: string) => void;

/** The index stores over one `artifact-data` connection's three bound handles. */
export class ArtifactIndex {
  constructor(private readonly kv: { attach: KV; possess: KV; reserve: KV }) {}

  readPossession(digest: string, caller: Caller) {
    return live<PossessionRow>(this.kv.possess, principalDigestKey(digest, caller));
  }
  readReservation(digest: string, caller: Caller) {
    return live<ReservationRow>(this.kv.reserve, principalDigestKey(digest, caller));
  }
  readAttachment(channel: string, digest: string) {
    return live<AttachmentRow>(this.kv.attach, attachmentKey(channel, digest));
  }

  /** The first step of every commit attempt: this attempt's reservation, replacing any earlier one. */
  async writeReservation(digest: string, caller: Caller, row: ReservationRow, guard: WriteGuard): Promise<void> {
    guard("the reservation");
    await this.kv.reserve.put(principalDigestKey(digest, caller), json(row));
  }

  /** The last step of a commit: the possession row carrying this attempt's reservation id. A CAS update
   *  of an existing row on a re-put, a create on a first put; a lost race re-reads and retries. */
  async writePossession(digest: string, caller: Caller, row: PossessionRow, guard: WriteGuard): Promise<void> {
    const key = principalDigestKey(digest, caller);
    for (let attempt = 0; attempt < 4; attempt++) {
      const e = await this.kv.possess.get(key);
      try {
        guard("the possession row");
        if (e === null || e.operation !== "PUT") await this.kv.possess.create(key, json(row));
        else await this.kv.possess.update(key, json(row), e.revision);
        return;
      } catch (err) {
        if (!isCasLoss(err)) throw err;
      }
    }
    throw new Error("the possession row kept changing underneath its write; the commit did not finish, retry the put");
  }

  /** Consume the confirmer's own reservation (plan section 6). Deleting a reservation never extends a
   *  lifetime. */
  async deleteReservation(digest: string, caller: Caller, guard: WriteGuard): Promise<void> {
    guard("consuming the reservation");
    await this.kv.reserve.delete(principalDigestKey(digest, caller));
  }

  /** A direct store's confirm: delete the caller's reservation only when it carries `reservationId`
   *  and `epoch`, at the revision read. A reservation a newer re-put wrote is left alone. */
  async consumeReservation(digest: string, caller: Caller, reservationId: string, epoch: string, guard: WriteGuard): Promise<void> {
    const key = principalDigestKey(digest, caller);
    const e = await this.kv.reserve.get(key);
    if (e === null || e.operation !== "PUT") return;
    let row: { reservationId?: string; pointerEpoch?: string };
    try { row = e.json(); } catch { return; }
    if (row.reservationId !== reservationId || row.pointerEpoch !== epoch) return;
    guard("consuming the reservation");
    try { await this.kv.reserve.delete(key, { previousSeq: e.revision }); }
    catch (err) { if (!isCasLoss(err)) throw err; }
  }

  /** Insert-if-absent attach, index row first (S19). Returns `false` when a live channel row already
   *  exists, which is left exactly as it is: attach is idempotent and lifetime-neutral. An `expired`
   *  tombstone is not live, so a confirm over one is a new attachment with a new expiry. */
  async attachIfAbsent(channel: string, digest: string, row: AttachmentRow, guard: WriteGuard): Promise<boolean> {
    if ((await this.readAttachment(channel, digest))?.value.state === "attached") return false;
    guard("the attachment index row");
    await this.kv.attach.put(attachmentIndexKey(digest, channel), json({ channel }));
    const key = attachmentKey(channel, digest);
    const e = await this.kv.attach.get(key);
    try {
      if (e !== null && e.operation === "PUT" && e.json<AttachmentRow>().state === "attached") return false;
      guard("the attachment");
      if (e === null || e.operation !== "PUT") await this.kv.attach.create(key, json(row));
      else await this.kv.attach.update(key, json(row), e.revision);
    } catch (err) {
      if (!isCasLoss(err)) throw err;
      return false;
    }
    return true;
  }

  /** Roll back an attach this caller just made (confirm's possession re-read failed): channel row
   *  first, then the index row (S19). */
  async rollbackAttach(channel: string, digest: string, guard: WriteGuard): Promise<void> {
    guard("rolling back the attachment");
    await this.kv.attach.delete(attachmentKey(channel, digest));
    guard("rolling back the attachment index row");
    await this.kv.attach.delete(attachmentIndexKey(digest, channel));
  }

  /** An attempt's row. Throws on a row that does not parse, so it never reads as an absent one. */
  async readAttempt(id: string): Promise<{ value: AttemptRow; revision: number } | undefined> {
    const e = await this.kv.attach.get(attemptKey(id));
    if (e === null || e.operation !== "PUT") return undefined;
    return { value: e.json<AttemptRow>(), revision: e.revision };
  }

  /** Write a new attempt row; `false` when the id is taken (never overwritten). */
  async createAttempt(row: AttemptRow, guard: WriteGuard): Promise<boolean> {
    guard("the attempt row");
    try { await this.kv.attach.create(attemptKey(row.attemptId), json(row)); return true; }
    catch (err) { if (isCasLoss(err)) return false; throw err; }
  }

  /** Move an attempt row at the revision read; `false` when another write landed first. */
  async moveAttempt(row: AttemptRow, revision: number, guard: WriteGuard): Promise<boolean> {
    guard("the attempt's move");
    try { await this.kv.attach.update(attemptKey(row.attemptId), json(row), revision); return true; }
    catch (err) { if (isCasLoss(err)) return false; throw err; }
  }

  /** A sender row: the time until which the attempt counts as pending and as open. */
  async writeAttemptSender(key: string, value: { pendingUntil?: number; openUntil: number }, guard: WriteGuard): Promise<void> {
    guard("the attempt's sender row");
    await this.kv.attach.put(key, json(value));
  }

  async deleteAttemptSender(key: string, guard: WriteGuard): Promise<void> {
    guard("removing the attempt's sender row");
    await this.kv.attach.delete(key);
  }

  /** An accepted attempt's hold on its digest, index row first (S19), so every pass that reads the
   *  digest index sees it as it sees a channel attachment. */
  async writeHold(row: AttemptRow, expiresAt: number, guard: WriteGuard): Promise<void> {
    const holder = attemptHolder(row.attemptId);
    guard("the attempt hold's index row");
    await this.kv.attach.put(attachmentIndexKey(row.digest, holder), json({ attempt: row.attemptId }));
    const hold: AttachmentRow = {
      state: "attached", confirmerLifecycleUid: row.from.lifecycleUid, name: row.name, mediaType: row.mediaType,
      size: row.size, createdAt: row.acceptedAt ?? row.createdAt, expiresAt, pinned: false,
    };
    guard("the attempt hold");
    await this.kv.attach.put(attachmentKey(holder, row.digest), json(hold));
  }

  /** Remove an attempt's hold: the hold row, then its index row (S19). */
  async removeHold(id: string, digest: string, guard: WriteGuard): Promise<void> {
    const holder = attemptHolder(id);
    guard("removing the attempt hold");
    await this.kv.attach.delete(attachmentKey(holder, digest));
    guard("removing the attempt hold's index row");
    await this.kv.attach.delete(attachmentIndexKey(digest, holder));
  }

  /** Clear an attachment's expiry: the explicit lifetime act (plan section 7). CAS on the row it read. */
  async pin(channel: string, digest: string, guard: WriteGuard): Promise<boolean> {
    const cur = await this.readAttachment(channel, digest);
    if (cur === undefined || cur.value.state !== "attached") return false;
    if (cur.value.pinned) return true;
    guard("the pin");
    await this.kv.attach.update(attachmentKey(channel, digest), json({ ...cur.value, pinned: true }), cur.revision);
    return true;
  }
}
