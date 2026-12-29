/**
 * The three artifact index stores as the artifacts service reads and writes them (plan section 4,
 * security S13, S19, S20).
 *
 * Every key comes from `artifact-keys.ts`; this module takes validated digests, channels and callers,
 * never a raw key. Reads are point reads by exact key. The buckets are `allow_direct: false`, so a get
 * is a leader-served `STREAM.MSG.GET` (SPEC 13.12): every read here authorizes an effect, so none may
 * be served by a follower. A stored value without the service's tag is no row (`artifact-index-rows.ts`).
 *
 * Rows:
 *  - possession `<digestToken>.<owner>.<actor>.<uid>`: `{size, name, mediaType, committedAt,
 *    reservationId}`, the commit-time metadata of that lifecycle's latest completed commit;
 *  - reservation, same key shape: `{deadline, reservationId}`, written first by every commit attempt;
 *  - a share's hold, beside the reservations: `{deadline, reservationId, pointerEpoch?}`, for a release that knows no
 *    shares ({@link ArtifactIndex.holdShared});
 *  - attachment `<place>.<digestToken>`, the place a channel or a share: `{state, confirmerLifecycleUid,
 *    name, mediaType, size, createdAt, expiresAt, pinned, objectEpoch?, commitId?, reservationId?, share?}`, and its digest-index row
 *    `=d.<digestToken>.<place>`, which holds nothing its key does not say.
 *
 * Order (S19): an attach writes the index row, then the channel row; a removal deletes the channel row,
 * then the index row. Between daemons too: a channel row lands only while its index row stands, and an index row
 * goes only while no attachment stands in its place ({@link dropIndexRow}). An earlier release does not make these
 * checks, and anything else can write the bucket, so the sweeps also read what holds bytes from the channel rows
 * themselves ({@link channelHolds}).
 *
 * Every write takes a `guard` and calls it immediately before that one publish, CAS retries and
 * rollback included, so the serve fence is checked at each actual mutation and never upstream of an
 * await (E18).
 */
import { ARTIFACT_ATTACHMENT_TTL_MS, EpEnvelopeError, isCasLoss } from "@cotal-ai/core";
import { isStored, type IndexEntry, type IndexRows, type IndexSet } from "./artifact-index-rows.js";
import { attachmentIndexKey, attachmentKey, digestIndexFilter, digestSharesFilter, indexKeyPlace, isIndexKey, newShareHoldKey, parseAttachmentKey, principalDigestKey, shareRef } from "./artifact-keys.js";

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
  /** On a store that takes bytes directly, the epoch of the kept object this attachment was made for.
   *  It gives that object and no later one stored under the same digest. Only a direct store's row has it. */
  objectEpoch?: string;
  /** The same on any other store, for a share only: the `commitId` of the record it was made for. */
  commitId?: string;
  /** The commit this attachment was made from, by its reservation. */
  reservationId?: string;
  /** On a share: who made it, and for whom. The maker's lifecycle is `confirmerLifecycleUid`. */
  share?: ShareEnds;
}

/** Whether a share was made for the stored object that `record` describes, and not for another one of its digest. Never
 *  for a record that names no object. */
export const madeFor = (share: AttachmentRow, record: { epoch?: string; commitId?: string }): boolean =>
  record.epoch !== undefined ? share.objectEpoch === record.epoch
    : record.commitId !== undefined && share.objectEpoch === undefined && share.commitId === record.commitId;

/** The two ends of a share. */
export interface ShareEnds { from: { owner: string; actor: string }; to: Caller }

/** A live row, or `undefined` for an absent key, a delete or purge marker (a tombstone is not a row: a
 *  deleted possession row read as present once let a confirm through) and a refused value. */
async function live<T>(kv: IndexRows, key: string): Promise<{ value: T; revision: number } | undefined> {
  const e = await kv.get(key);
  return e === null || e.operation !== "PUT" ? undefined : { value: e.json<T>(), revision: e.revision };
}

/** Delete the index row of an attachment at `revision`, unless an attachment stands in its place when the delete
 *  lands, or a value that cannot be read. An index row written since belongs to an attachment being made, and stays.
 *  `read` reads the latest message of one key. */
export async function dropIndexRow(attach: IndexRows, read: (key: string) => Promise<IndexEntry | null | undefined>, place: string, digest: string, revision: number, guard: () => void | Promise<void>): Promise<void> {
  const only = async () => {
    const e = await read(attachmentKey(place, digest)) ?? undefined;
    return !isStored(e) || (e.operation === "PUT" && e.json<AttachmentRow>().state === "expired");
  };
  await attach.deleteIf(attachmentIndexKey(digest, place), revision, only, guard);
}

/** What is stored in the place of each attachment and share, by digest. One scan of the bucket, so a row is found
 *  whether or not its index row exists. */
export async function attachmentsByDigest(attach: IndexRows): Promise<Map<string, IndexEntry[]>> {
  const byDigest = new Map<string, IndexEntry[]>();
  for (const e of (await attach.scan()).filter(isStored)) {
    if (isIndexKey(e.key)) continue;
    let digest: string;
    try { ({ digest } = parseAttachmentKey(e.key)); } catch { continue; }
    const entries = byDigest.get(digest);
    if (entries === undefined) byDigest.set(digest, [e]); else entries.push(e);
  }
  return byDigest;
}

/** The channel rows that keep bytes, by digest: every attached row, and every refused value in the place of
 *  one. */
export async function channelHolds(attach: IndexRows): Promise<Map<string, (AttachmentRow | "refused")[]>> {
  const holds = new Map<string, (AttachmentRow | "refused")[]>();
  for (const [digest, entries] of await attachmentsByDigest(attach)) {
    const held = entries.map((e) => e.operation === "REFUSED" ? "refused" as const : e.json<AttachmentRow>()).filter((row) => row === "refused" || row.state === "attached");
    if (held.length > 0) holds.set(digest, held);
  }
  return holds;
}

/** Whether an attachment or a share of `digest`, ended or not, was made from the commit that `reservationId`
 *  belongs to. Undefined when none says so and one of them fails its tag. Every row is read now. `seen` only names
 *  keys that an earlier {@link attachmentsByDigest} found, among them those that lost their index row. A row this
 *  service wrote for another store says what it says here too. By scans, as the sweep reads. */
export async function attachedFrom(attach: IndexRows, digest: string, reservationId: string, seen: readonly IndexEntry[]): Promise<boolean | undefined> {
  const keys = new Set(seen.map((e) => e.key));
  for (const idx of (await attach.scan(digestIndexFilter(digest))).filter(isStored)) {
    try { keys.add(attachmentKey(indexKeyPlace(digest, idx.key), digest)); } catch { continue; }
  }
  const rows = new Map((await attach.scan(digestSharesFilter(digest), { anyStore: true })).map((e) => [e.key, e]));
  for (const key of keys) {
    const row = rows.has(key) ? undefined : await attach.one(key, { anyStore: true });
    if (row !== undefined) rows.set(key, row);
  }
  const found = [...rows.values()];
  if (found.some((e) => e.operation === "PUT" && e.json<AttachmentRow>().reservationId === reservationId)) return true;
  return found.some((e) => e.operation === "REFUSED") ? undefined : false;
}

/** The shares of `digest` that this service wrote, ended ones included, by a scan on `attach`. More than `atMost`
 *  records under the digest throw `TooManyIndexRows`, so an answer is never a part of them. */
export async function sharesOf(attach: IndexRows, digest: string, atMost: number): Promise<{ ref: string; row: AttachmentRow }[]> {
  return (await attach.live(digestSharesFilter(digest), { atMost })).map((e) => ({ ref: shareRef(parseAttachmentKey(e.key).place), row: e.json<AttachmentRow>() }));
}

/** The revisions of an attachment this service wrote: its row's and its index row's. */
export interface Attached { row: number; index: number }

/** Called immediately before one write; throws to stop it. */
export type WriteGuard = (what: string) => void | Promise<void>;

/** The index stores over one `artifact-data` connection's three bound handles. */
export class ArtifactIndex {
  constructor(private readonly kv: IndexSet) {}

  /** The caller's possession, or `taken` while the sweep holds it and has not yet decided about the file. */
  async readPossession(digest: string, caller: Caller): Promise<{ value: PossessionRow; revision: number } | "taken" | undefined> {
    const e = await this.kv.possess.get(principalDigestKey(digest, caller));
    if (e?.taken !== undefined) return "taken";
    return e?.operation === "PUT" ? { value: e.json<PossessionRow>(), revision: e.revision } : undefined;
  }
  readReservation(digest: string, caller: Caller) {
    return live<ReservationRow>(this.kv.reserve, principalDigestKey(digest, caller));
  }
  readAttachment(place: string, digest: string) {
    return live<AttachmentRow>(this.kv.attach, attachmentKey(place, digest));
  }
  /** What stands under a share's ref and digest: its row, ended or not, `refused` for a value this service did
   *  not write there, or undefined. */
  async readShare(place: string, digest: string): Promise<AttachmentRow | "refused" | undefined> {
    const e = await this.kv.attach.get(attachmentKey(place, digest)) ?? undefined;
    if (!isStored(e)) return undefined;
    return e.operation === "REFUSED" ? "refused" : e.json<AttachmentRow>();
  }

  /** The first step of every commit attempt: this attempt's reservation, replacing any earlier one. */
  async writeReservation(digest: string, caller: Caller, row: ReservationRow, guard: WriteGuard): Promise<void> {
    await this.kv.reserve.put(principalDigestKey(digest, caller), row, { guard: () => guard("the reservation") });
  }

  /** The last step of a commit: the possession row carrying this attempt's reservation id. A CAS update
   *  of an existing row on a re-put, a create on a first put; a lost race re-reads and retries. */
  async writePossession(digest: string, caller: Caller, row: PossessionRow, guard: WriteGuard): Promise<void> {
    const key = principalDigestKey(digest, caller);
    for (let attempt = 0; attempt < 4; attempt++) {
      const e = await this.kv.possess.get(key);
      const at = () => guard("the possession row");
      try {
        if (e === null || e.operation !== "PUT") await this.kv.possess.create(key, row, at);
        else await this.kv.possess.update(key, row, e.revision, at);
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
    await this.kv.reserve.delete(principalDigestKey(digest, caller), { guard: () => guard("consuming the reservation") });
  }

  /** Delete the caller's reservation only when it carries `reservationId` and, on a direct store, `epoch`,
   *  at the revision read. A reservation a newer re-put wrote is left alone. */
  async consumeReservation(digest: string, caller: Caller, reservationId: string, epoch: string | undefined, guard: WriteGuard): Promise<void> {
    const key = principalDigestKey(digest, caller);
    const e = await this.kv.reserve.get(key);
    if (e === null || e.operation !== "PUT") return;
    const row = e.json<{ reservationId?: string; pointerEpoch?: string }>();
    if (row.reservationId !== reservationId || row.pointerEpoch !== epoch) return;
    try { await this.kv.reserve.delete(key, { guard: () => guard("consuming the reservation"), previousSeq: e.revision }); }
    catch (err) { if (!isCasLoss(err)) throw err; }
  }

  /** Keep a file that is about to be shared from an earlier release, until the share lapses. Such a release does not read a
   *  share, and its sweep would remove a file that only a share keeps. It leaves one alone that has a reservation with
   *  time left, on a direct store at the kept object's epoch. This is one, under a key of its own: it is written
   *  once, and nothing changes, repairs or ends it. This release does not count it as holding anything
   *  ({@link isShareHold}); the sweep deletes it when its time is over. */
  private async holdShared(digest: string, from: ShareEnds["from"], { expiresAt: deadline, objectEpoch }: AttachmentRow, guard: WriteGuard): Promise<void> {
    const key = newShareHoldKey(digest, from);
    await this.kv.reserve.create(key, { deadline, reservationId: key.slice(key.lastIndexOf(".") + 1), ...(objectEpoch === undefined ? {} : { pointerEpoch: objectEpoch }) }, () => guard("the hold of the share"));
  }

  /** Insert-if-absent attach, index row first (S19), and the attachment right behind it. A live
   *  channel row that already exists is left exactly as it is: attach is idempotent and lifetime-neutral. An
   *  `expired` tombstone is not live, nor is a row made for another stored object, so a confirm over one is a
   *  new attachment with a new expiry. A share is written once: whatever is stored in its place stays. Returns
   *  the revisions it wrote, or undefined when it wrote no attachment. */
  async attachIfAbsent(place: string, digest: string, row: AttachmentRow, guard: WriteGuard): Promise<Attached | undefined> {
    const key = attachmentKey(place, digest);
    const read = async () => {
      const e = await this.kv.attach.get(key) ?? undefined;
      if (row.share !== undefined) return { e, holds: isStored(e) };
      const r = e?.operation === "PUT" ? e.json<AttachmentRow>() : undefined;
      return { e, holds: r?.state === "attached" && r.objectEpoch === row.objectEpoch };
    };
    for (let attempt = 0; attempt < 4; attempt++) {
      const { e, holds } = await read();
      if (holds) return undefined;
      // Before the share, so that none stands without it.
      if (row.share !== undefined && attempt === 0) await this.holdShared(digest, row.share.from, row, guard);
      try {
        const made = await this.kv.attach.putBehind({ key: attachmentIndexKey(digest, place), guard: () => guard("the attachment index row") }, key, row,
          { guard: () => guard("the attachment"), previousSeq: e?.revision ?? 0 });
        return { row: made.row, index: made.first };
      } catch (err) {
        // Whatever took the key meanwhile is judged like the first read: it may not be this attachment.
        if (!isCasLoss(err)) throw err;
      }
    }
    throw new Error("the attachment kept changing underneath its write; retry the confirm");
  }

  /** Roll back an attach this caller just made (confirm's possession re-read failed): channel row first, then the
   *  index row (S19). A row that another daemon has ended or replaced since is not this one. */
  async rollbackAttach(place: string, digest: string, made: Attached, guard: WriteGuard): Promise<void> {
    try { await this.kv.attach.delete(attachmentKey(place, digest), { guard: () => guard("rolling back the attachment"), previousSeq: made.row }); }
    catch (err) { if (isCasLoss(err)) return; throw err; }
    await this.dropIndexRow(place, digest, made.index, () => guard("rolling back the attachment index row"));
  }

  /** The revision of an attachment's index row, or undefined without one. For {@link dropIndexRow}: read it before
   *  the attachment is judged. */
  async indexRowAt(place: string, digest: string): Promise<number | undefined> {
    const e = await this.kv.attach.get(attachmentIndexKey(digest, place));
    return e?.operation === "PUT" ? e.revision : undefined;
  }

  /** {@link dropIndexRow}, where there was one. */
  async dropIndexRow(place: string, digest: string, revision: number | undefined, guard: () => void | Promise<void>): Promise<void> {
    if (revision !== undefined) await dropIndexRow(this.kv.attach, (key) => this.kv.attach.get(key), place, digest, revision, guard);
  }

  /** End an attachment now: it becomes the tombstone an expiry leaves, so nothing opens it and it holds no
   *  bytes. CAS on the row the caller was judged by. Its index row is the caller's to drop. */
  async end(place: string, digest: string, row: { value: AttachmentRow; revision: number }, now: number, guard: WriteGuard): Promise<void> {
    try { await this.kv.attach.update(attachmentKey(place, digest), { ...row.value, state: "expired", expiresAt: now + ARTIFACT_ATTACHMENT_TTL_MS }, row.revision, () => guard("the end of the share")); }
    catch (err) {
      if (isCasLoss(err)) throw new EpEnvelopeError("unavailable", "unshare: the share changed underneath this request; retry", undefined, "not-executed");
      throw err;
    }
  }

  /** Clear an attachment's expiry: the explicit lifetime act (plan section 7). CAS on the row the caller
   *  was judged by. */
  async pin(place: string, digest: string, row: { value: AttachmentRow; revision: number }, guard: WriteGuard): Promise<void> {
    if (row.value.pinned) return;
    try { await this.kv.attach.update(attachmentKey(place, digest), { ...row.value, pinned: true }, row.revision, () => guard("the pin")); }
    catch (err) {
      if (isCasLoss(err)) throw new EpEnvelopeError("unavailable", "pin: the attachment changed underneath the pin; retry", undefined, "not-executed");
      throw err;
    }
  }
}
