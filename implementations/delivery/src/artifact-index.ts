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
 *  - attachment `<place>.<digestToken>`, the place a channel or a share: `{state, confirmerLifecycleUid,
 *    name, mediaType, size, createdAt, expiresAt, pinned, objectEpoch?, reservationId?, share?}`, and its digest-index row
 *    `=d.<digestToken>.<place>`, which holds nothing its key does not say.
 *
 * Order (S19): an attach writes the index row, then the channel row; a removal deletes the channel row,
 * then the index row. So one daemon never leaves a LIVE channel row without its index row. Two around a
 * lease change can, and so can anything else that writes the bucket, so the sweeps also read what holds
 * bytes from the channel rows themselves ({@link channelHolds}).
 *
 * Every write takes a `guard` and calls it immediately before that one publish, CAS retries and
 * rollback included, so the serve fence is checked at each actual mutation and never upstream of an
 * await (E18).
 */
import { ARTIFACT_ATTACHMENT_TTL_MS, EpEnvelopeError, isCasLoss } from "@cotal-ai/core";
import { isStored, type IndexEntry, type IndexRows, type IndexSet } from "./artifact-index-rows.js";
import { attachmentIndexKey, attachmentKey, digestIndexFilter, digestSharesFilter, indexKeyPlace, isIndexKey, parseAttachmentKey, principalDigestKey, shareHoldKey } from "./artifact-keys.js";

export interface Caller { owner: string; actor: string; uid: string }

export interface PossessionRow { size: number; name: string; mediaType: string; committedAt: number; reservationId: string }
export interface ReservationRow {
  deadline: number;
  reservationId: string;
  /** The `ref` of the share this row stands beside ({@link ShareHold}). It reserves nothing itself. */
  heldFor?: string;
}
/** {@link ArtifactIndex.holdForShare}'s row. `pointerEpoch` is the kept object's on a direct store. */
export interface ShareHold extends ReservationRow { heldFor: string; heldSince: number; pointerEpoch?: string }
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
   *  It gives that object and no later one stored under the same digest. */
  objectEpoch?: string;
  /** The commit this attachment was made from, by its reservation. */
  reservationId?: string;
  /** On a share: who made it, and for whom. The maker's lifecycle is `confirmerLifecycleUid`. */
  share?: ShareEnds;
}

/** The two ends of a share. */
export interface ShareEnds { from: { owner: string; actor: string }; to: Caller }

/** A live row, or `undefined` for an absent key, a delete or purge marker (a tombstone is not a row: a
 *  deleted possession row read as present once let a confirm through) and a refused value. */
async function live<T>(kv: IndexRows, key: string): Promise<{ value: T; revision: number } | undefined> {
  const e = await kv.get(key);
  return e === null || e.operation !== "PUT" ? undefined : { value: e.json<T>(), revision: e.revision };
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

/** Called immediately before one write; throws to stop it. */
export type WriteGuard = (what: string) => void;

/** Make the hold beside a share that stands the one it calls for: its end, and its object's epoch. It is missing after
 *  a cut, and is a losing attempt's when two daemons made the share at once. `read` reads the hold as the caller's
 *  credential may, and `seen` is the hold as a scan just read it. A hold that cannot be read keeps the bytes as it
 *  stands, and one that another write takes meanwhile is left to the next sweep. */
export async function settleHold(reserve: IndexRows, read: (key: string) => Promise<IndexEntry | null | undefined>, digest: string, ref: string, row: AttachmentRow, now: number, guard: WriteGuard, seen?: IndexEntry): Promise<void> {
  if (row.state !== "attached" || row.share === undefined) return;
  const key = shareHoldKey(digest, row.share.from, ref);
  const right = (e: IndexEntry | null | undefined) => {
    const h = e?.operation === "PUT" ? e.json<ShareHold>() : undefined;
    return h?.heldFor === ref && h.deadline === row.expiresAt && h.pointerEpoch === row.objectEpoch;
  };
  if (right(seen)) return;
  const at = await read(key);
  if (right(at) || at?.operation === "REFUSED") return;
  const hold = { deadline: row.expiresAt, heldSince: now, reservationId: ref, heldFor: ref, ...(row.objectEpoch === undefined ? {} : { pointerEpoch: row.objectEpoch }) } satisfies ShareHold;
  try { await reserve.put(key, hold, { guard: () => guard("the share's hold"), previousSeq: at?.revision ?? 0 }); }
  catch (err) { if (!isCasLoss(err)) throw err; }
}

/** The index stores over one `artifact-data` connection's three bound handles. */
export class ArtifactIndex {
  constructor(private readonly kv: IndexSet) {}

  readPossession(digest: string, caller: Caller) {
    return live<PossessionRow>(this.kv.possess, principalDigestKey(digest, caller));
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

  /** Hold a shared file's bytes for a daemon of a release before sharing, which reads no share and would remove
   *  them. It does read reservations. This one stands beside the share, under a key no upload has, until the share
   *  lapses. Written before the share, by every attempt at it; {@link settleHold} makes it the one the share calls
   *  for. This release judges by the share alone and removes the row with it. Returns the row's revision. */
  holdForShare(digest: string, from: { owner: string; actor: string }, ref: string, row: Omit<ShareHold, "reservationId" | "heldFor">, guard: WriteGuard): Promise<number> {
    return this.kv.reserve.put(shareHoldKey(digest, from, ref), { ...row, reservationId: ref, heldFor: ref } satisfies ShareHold, { guard: () => guard("the share's hold") });
  }
  /** {@link settleHold} for the share stored under `ref`, if one stands there. */
  async settleShareHold(place: string, digest: string, ref: string, now: number, guard: WriteGuard): Promise<void> {
    const row = await this.readShare(place, digest);
    if (row !== undefined && row !== "refused") await settleHold(this.kv.reserve, (key) => this.kv.reserve.get(key), digest, ref, row, now, guard);
  }
  /** Remove a share's hold: whatever it is, or with `revision` only the one written then. */
  async dropShareHold(digest: string, from: { owner: string; actor: string }, ref: string, guard: WriteGuard, revision?: number): Promise<void> {
    try { await this.kv.reserve.delete(shareHoldKey(digest, from, ref), { guard: () => guard("the ended share's hold"), ...(revision === undefined ? {} : { previousSeq: revision }) }); }
    catch (err) { if (revision === undefined || !isCasLoss(err)) throw err; }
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

  /** Insert-if-absent attach, index row first (S19). Returns `false` when a live channel row already
   *  exists, which is left exactly as it is: attach is idempotent and lifetime-neutral. An `expired`
   *  tombstone is not live, nor is a row made for another stored object, so a confirm over one is a new
   *  attachment with a new expiry. A share is written once: whatever is stored in its place stays. Returns the
   *  revision of the row it wrote, or undefined when it wrote none. */
  async attachIfAbsent(place: string, digest: string, row: AttachmentRow, guard: WriteGuard): Promise<number | undefined> {
    const key = attachmentKey(place, digest);
    const read = async () => {
      const e = await this.kv.attach.get(key) ?? undefined;
      if (row.share !== undefined) return { e, holds: isStored(e) };
      const r = e?.operation === "PUT" ? e.json<AttachmentRow>() : undefined;
      return { e, holds: r?.state === "attached" && r.objectEpoch === row.objectEpoch };
    };
    if ((await read()).holds) return undefined;
    await this.kv.attach.put(attachmentIndexKey(digest, place), {}, { guard: () => guard("the attachment index row") });
    for (let attempt = 0; attempt < 4; attempt++) {
      const { e, holds } = await read();
      if (holds) return undefined;
      try {
        return await this.kv.attach.put(key, row, { guard: () => guard("the attachment"), previousSeq: e?.revision ?? 0 });
      } catch (err) {
        // Whatever took the key meanwhile is judged like the first read: it may not be this attachment.
        if (!isCasLoss(err)) throw err;
      }
    }
    throw new Error("the attachment kept changing underneath its write; retry the confirm");
  }

  /** Roll back an attach this caller just made at `revision` (confirm's possession re-read failed): channel row
   *  first, then the index row (S19). A row that another daemon has ended or replaced since is not this one. */
  async rollbackAttach(place: string, digest: string, revision: number, guard: WriteGuard): Promise<void> {
    try { await this.kv.attach.delete(attachmentKey(place, digest), { guard: () => guard("rolling back the attachment"), previousSeq: revision }); }
    catch (err) { if (isCasLoss(err)) return; throw err; }
    await this.kv.attach.delete(attachmentIndexKey(digest, place), { guard: () => guard("rolling back the attachment index row") });
  }

  /** End an attachment now: it becomes the tombstone an expiry leaves, so nothing opens it and it holds no
   *  bytes. CAS on the row the caller was judged by. */
  async end(place: string, digest: string, row: { value: AttachmentRow; revision: number }, now: number, guard: WriteGuard): Promise<void> {
    try { await this.kv.attach.update(attachmentKey(place, digest), { ...row.value, state: "expired", expiresAt: now + ARTIFACT_ATTACHMENT_TTL_MS }, row.revision, () => guard("the end of the share")); }
    catch (err) {
      if (isCasLoss(err)) throw new EpEnvelopeError("unavailable", "unshare: the share changed underneath this request; retry", undefined, "not-executed");
      throw err;
    }
    await this.kv.attach.delete(attachmentIndexKey(digest, place), { guard: () => guard("the ended share's index row") });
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
