/**
 * The artifacts sweep (A1, plan section 6). Runs on the `artifact-sweeper` connection of the lease
 * holder only, every pass under the per-digest lock the request path also takes, and re-checks the serve
 * fence before every write. Each step is a delete keyed by digest, so a crash between any two is
 * finished by the next pass. Passes 1 and 2 leave a digest that a request holds to the next sweep: on a store
 * that takes bytes directly, that request may wait for the store for any time. Where pass 1 left a lapsed
 * reservation, a direct store's own passes leave the digest too, or they would delete the rows that its audit
 * event is judged by. Pass 2 leaves such a digest too: its old tombstone may be that evidence.
 *
 *  1. A reservation past its deadline is deleted. It emits `artifact.unconfirmed-commit` only when that
 *     principal's possession row carries the same `reservationId` (S20) and no attachment or share was
 *     made from that commit: a daemon that stopped between an attachment and its last step leaves the
 *     reservation too. Both are read before the delete, and before pass 2 removes any row: a reservation
 *     lapses long before an attachment made from its commit does. A row written for another store counts
 *     like any other here. When no attachment or share names the commit and one of them, or the possession
 *     row, fails its tag, that is not known and never will be, since such a value stays that way: it emits
 *     `artifact.undecided-commit` instead. After the delete the rows are read once more, for what another
 *     daemon wrote meanwhile; when that read fails, it is not known either. On a store that takes bytes
 *     directly the events are the same, and the delete is made at the revision this pass read, so a re-put's fresh reservation is never taken.
 *     The reservation of a lifecycle that is over ({@link transferOver}) goes before its deadline, judged the same way.
 *  2. An attachment past `expiresAt` and not pinned, or a share made for a lifecycle that is over, becomes a
 *     tombstone (`state: expired`), so the next fetch says `artifact expired`; a tombstone 14 days past its own
 *     `expiresAt` is deleted, channel row first, then its index row (S19). An index row with nothing stored in its attachment's place is deleted
 *     too once it is an hour old: a daemon that stops between the two leaves it.
 *  3 and 4. A digest the store holds anything for, or with possession rows, that has no live attachment
 *     and no live reservation, is reclaimed ({@link reclaim}): its possession rows are taken, it is judged
 *     again, and then its commit record goes and then its bytes. What holds a digest is read from the
 *     attachment rows themselves, never from their index rows, which this sweep and others delete. A store that
 *     takes bytes directly runs its own passes here instead (`artifact-direct-sweep.ts`), claim first.
 *  5. An upload the store took block by block (`ArtifactStoreSpace.uploads`) that this daemon does not hold, and
 *     that is not the one its digest's commit record names, loses its blocks once the passes have found it so for an
 *     hour under one unbroken hold of the lease ({@link UnheldUploads}). Another daemon commits only while it holds
 *     the lease, so none has been able to since. It loses them sooner once its own end has passed, which its blocks
 *     carry (`ArtifactStoreUploads.endsAt`), so a service that starts again and again does not keep them. A block that
 *     lands after that removal is found later, by itself (`ArtifactStoreUploads.list`), and goes by the same rules.
 *     Without a commit record a stored reservation keeps the blocks, for a
 *     commit that was cut between the two. A record the store can't vouch for keeps them too, until the digest itself
 *     is reclaimed. The one that a commit record named which this sweep removed waits for nothing: it was committed, so
 *     every block had landed and no daemon commits it again. The open uploads of a lifecycle that is over are dropped
 *     before pass 1, and the hour begins then.
 *
 * A refused value (`artifact-index-rows.ts`) on an attachment or a reservation keeps bytes, because the
 * row it stands in for may have held them. The sweep deletes only rows of the service's own, so it keeps
 * them until a new row replaces the value.
 *
 * The sweep reaches the bytes only through the artifact store it is handed: its inventory, and its
 * two removal steps. It reads no object bytes and writes none.
 */
import { ARTIFACT_ATTACHMENT_TTL_MS, ARTIFACT_INDEX_MARKER_TTL_MS, isCasLoss, principalKey, sessionTransferOf, type ArtifactStoreSpace, type CotalEndpoint } from "@cotal-ai/core";
import { isStored, type IndexEntry, type IndexSet } from "./artifact-index-rows.js";
import { deleteAt } from "./artifact-direct-index.js";
import { attachmentIndexKey, attachmentKey, digestOfToken, digestPrincipalFilter, isIndexKey, isShareHold, isSharePlace, parseAttachmentKey, parseIndexKey } from "./artifact-keys.js";
import { attachedFrom, attachmentsByDigest, channelHolds, dropIndexRow, type AttachmentRow, type Caller, type PossessionRow, type ReservationRow } from "./artifact-index.js";
import type { DigestLocks } from "./artifact-verbs.js";
import type { DirectSweepReport } from "./artifact-direct-sweep.js";

/** The audit event a lapsed reservation of a finished commit emits. */
export const UNCONFIRMED_COMMIT_EVENT = "artifact.unconfirmed-commit";
/** Emitted in its place when no row names the commit and a value that may have fails its tag. */
export const UNDECIDED_COMMIT_EVENT = "artifact.undecided-commit";

export interface SweepDeps {
  space: string;
  /** The space's artifact store, opened over the sweeper's handles. */
  objects: ArtifactStoreSpace;
  kv: IndexSet;
  locks: DigestLocks;
  /** Throws when the serving generation this sweep runs under has ended. Called immediately before
   *  every write (E18). */
  fence: (what: string) => void;
  /** On a direct store, its passes (`artifact-direct-sweep.ts`), run in place of passes 3 and 4 with the locks given. */
  direct?: (now: number, locks: Pick<DigestLocks, "ifFree">, over: SweepDeps["over"]) => Promise<DirectSweepReport>;
  /** Whether what this lifecycle holds ends now, before its own time ({@link transferOver}). Absent: nothing does. */
  over?: (holder: Caller) => Promise<boolean>;
  /** Drop the open uploads that this daemon holds for a lifecycle that is over. */
  dropUploads?: (over: NonNullable<SweepDeps["over"]>) => Promise<void>;
  /** Whether this daemon still holds an upload. Absent: pass 5 does not run, and no upload's blocks go. */
  holdsUpload?: (uploadId: string) => boolean;
  /** One audit event for a lapsed reservation. */
  emit: (event: { event: typeof UNCONFIRMED_COMMIT_EVENT | typeof UNDECIDED_COMMIT_EVENT; digest: string; principal: string; lifecycleUid: string }) => void;
  now?: () => number;
  /** Ordered test barriers, awaited under the digest lock: after the reclaim decision, after its possessions were
   *  taken, and between the commit record's removal and the bytes'. Absent in a running daemon. */
  hold?: (point: "reclaim-decided" | "possessions-taken" | "between-purges", digest: string) => Promise<void>;
}

export interface SweepReport {
  tombstoned: number;
  tombstonesDeleted: number;
  reservationsDeleted: number;
  unconfirmedCommits: number;
  digestsReclaimed: number;
  uploadsRemoved: number;
  direct?: DirectSweepReport;
}

/** The digest a possession or reservation key names, and its principal and lifecycle. */
function splitPrincipalKey(key: string): { digest: string; principal: string; lifecycleUid: string; holder: Caller } | undefined {
  const parts = key.split(".");
  if (parts.length !== 4) return undefined;
  try { return { digest: digestOfToken(parts[0]!), principal: `${parts[1]}.${parts[2]}`, lifecycleUid: parts[3]!, holder: { owner: parts[1]!, actor: parts[2]!, uid: parts[3]! } }; }
  catch { return undefined; }
}

/** What a name that the space's host gave out for one transfer of a saved session holds here ends with that name's
 *  lifecycle (SPEC 13.23, Lifetime). The form of the name only says whom this is asked about. The answer is the marker
 *  that retirement leaves on the lifecycle's row. Without it, and when it can't be read, everything keeps its time. */
export const transferOver = (delivery: Pick<CotalEndpoint, "lifecycleRetired">, log: (line: string) => void): NonNullable<SweepDeps["over"]> =>
  async ({ owner, actor, uid }) => {
    if (sessionTransferOf(actor) === undefined) return false;
    try { return await delivery.lifecycleRetired(principalKey(owner, actor).key, uid); }
    catch (e) { log(`! artifacts: whether ${actor} has ended can't be read (${(e as Error).message}); what it holds stays until a later sweep`); return false; }
  };

/** How old an index row without an attachment has to be before it goes. A daemon of an earlier release may still be
 *  writing the attachment. Where it takes longer only its index row is missing: {@link reclaim} reads the attachments. */
const ORPHAN_INDEX_ROW_MS = 60 * 60 * 1000;
/** How long the passes of one daemon have to find an upload that it does not hold before its blocks go. */
export const UNHELD_UPLOAD_MS = 60 * 60 * 1000;

/** Delete an index row whose attachment is not stored. */
async function dropOrphanIndexRow(deps: SweepDeps, key: string, now: number): Promise<void> {
  let place: string, digest: string;
  try { ({ place, digest } = parseIndexKey(key)); } catch { return; }
  await deps.locks.ifFree(digest, async () => {
    const idx = await deps.kv.attach.one(key);
    if (idx?.operation !== "PUT" || now - idx.at < ORPHAN_INDEX_ROW_MS) return;
    await dropIndexRow(deps.kv.attach, (at) => deps.kv.attach.one(at), place, digest, idx.revision, () => deps.fence("the orphan index row delete"));
  });
}

/** Write the possessions of `digest` that a sweep took back into their places. One put there since stays. */
async function putBack(deps: SweepDeps, digest: string): Promise<void> {
  for (const e of await deps.kv.possess.scan(digestPrincipalFilter(digest))) {
    if (e.taken === undefined) continue;
    try { await deps.kv.possess.put(e.key, e.taken, { guard: () => deps.fence("the possession row put back"), previousSeq: e.revision }); }
    catch (err) { if (!isCasLoss(err)) throw err; }
  }
}

const reserved = async (deps: SweepDeps, digest: string) => (await deps.kv.reserve.scan(digestPrincipalFilter(digest))).some((e) => isStored(e) && !isShareHold(e.key));

/** Passes 3 and 4 on a store that this service writes: remove every file that nothing holds.
 *
 *  Until its own serving ends, another daemon may attach or share a file here, and it does not wait for this lock.
 *  It writes its row first and reads the possession after that. So the possessions are taken first here, and the
 *  rows are read after that: either that daemon finds no possession and takes its row back, or its row is seen here
 *  and the possessions are put back. A taken possession is a deletion marker that keeps its row, so where this pass
 *  stops, the next one decides again. The markers lose their rows before the first byte goes.
 *
 *  Returns the uploads that the removed records named: their blocks are left for pass 5. */
async function reclaim(deps: SweepDeps, report: SweepReport): Promise<Set<string>> {
  const { attach, possess } = deps.kv;
  const candidates = new Set<string>(), takenBefore = new Set<string>();
  for (const e of await possess.scan()) {
    if (e.operation !== "PUT" && e.taken === undefined) continue;
    const digest = splitPrincipalKey(e.key)?.digest;
    if (digest === undefined) continue;
    candidates.add(digest);
    if (e.taken !== undefined) takenBefore.add(digest);
  }
  for (const d of await deps.objects.digests()) candidates.add(d);

  const held = await channelHolds(attach);
  const free: string[] = [];
  for (const digest of candidates) {
    await deps.locks.run(digest, async () => {
      if (held.has(digest) || await reserved(deps, digest)) {
        if (takenBefore.has(digest)) await putBack(deps, digest);
        return;
      }
      await deps.hold?.("reclaim-decided", digest);
      for (const e of await possess.live(digestPrincipalFilter(digest))) {
        try { await possess.take(e, () => deps.fence("taking the possession row")); }
        catch (err) { if (!isCasLoss(err)) throw err; }
      }
      await deps.hold?.("possessions-taken", digest);
      free.push(digest);
    });
  }
  const committed = new Set<string>();
  if (free.length === 0) return committed;

  const heldNow = await channelHolds(attach);
  for (const digest of free) {
    await deps.locks.run(digest, async () => {
      const rows = await possess.scan(digestPrincipalFilter(digest));
      // A possession that is there now was written since, by an upload.
      if (heldNow.has(digest) || rows.some((e) => e.operation === "PUT") || await reserved(deps, digest)) return putBack(deps, digest);
      for (const e of rows) {
        if (e.taken !== undefined && !(await deleteAt(possess, e.key, e.revision, deps.fence, "the possession row delete"))) return putBack(deps, digest);
      }
      const record = await deps.objects.uploads?.record(digest);
      // The store runs the fence immediately before each removal's effect (E18).
      await deps.objects.removeRecord(digest, deps.fence);
      if (typeof record === "object" && record.uploadId !== undefined) committed.add(record.uploadId);
      await deps.hold?.("between-purges", digest);
      await deps.objects.removeBytes(digest, deps.fence);
      report.digestsReclaimed++;
    });
  }
  return committed;
}

/** Since when the passes find each upload that this daemon does not hold, for one unbroken hold of the lease. When the
 *  lease was away, another daemon may have served and be committing one of them, so the time begins again. */
export class UnheldUploads {
  private incarnation: number | undefined;
  private since = new Map<string, number>();

  under(incarnation: number): Map<string, number> {
    if (this.incarnation !== incarnation) {
      this.incarnation = incarnation;
      this.since = new Map();
    }
    return this.since;
  }
}

/** One sweep, every pass. `unheld` is what {@link UnheldUploads} keeps from one pass to the next. Without it no upload
 *  is old enough to go. */
export async function sweepOnce(deps: SweepDeps, unheld = new Map<string, number>()): Promise<SweepReport> {
  const now = deps.now?.() ?? Date.now();
  const report: SweepReport = { tombstoned: 0, tombstonesDeleted: 0, reservationsDeleted: 0, unconfirmedCommits: 0, digestsReclaimed: 0, uploadsRemoved: 0 };

  if (deps.over !== undefined) await deps.dropUploads?.(deps.over);

  // Pass 1: lapsed reservations, and those of a lifecycle that is over. It never runs again, so one answer is enough.
  const lapsed: IndexEntry[] = [], over = new Set<string>();
  for (const e of await deps.kv.reserve.live()) {
    if (e.json<ReservationRow>().deadline <= now) { lapsed.push(e); continue; }
    const holder = isShareHold(e.key) ? undefined : splitPrincipalKey(e.key)?.holder;
    if (holder === undefined || !(await deps.over?.(holder))) continue;
    over.add(e.key);
    lapsed.push(e);
  }
  const attachments = lapsed.length === 0 ? undefined : await attachmentsByDigest(deps.kv.attach);
  const unsettled = new Set<string>();
  for (const e of lapsed) {
    if (isShareHold(e.key)) {
      // No upload stands behind it, so there is nothing to judge. It is written once, so nobody else changes it.
      try {
        await deps.kv.reserve.delete(e.key, { guard: () => deps.fence("the delete of a share's hold"), previousSeq: e.revision });
        report.reservationsDeleted++;
      } catch (err) { if (!isCasLoss(err)) throw err; }
      continue;
    }
    const k = splitPrincipalKey(e.key);
    if (k === undefined) continue;
    let reached = false;
    await deps.locks.ifFree(k.digest, async () => {
      reached = true;
      const cur = await deps.kv.reserve.one(e.key);
      if (cur?.operation !== "PUT") return;
      const live = cur.json<ReservationRow>();
      if (live.deadline > now && !over.has(e.key)) return;
      const possession = await deps.kv.possess.one(e.key, { anyStore: true });
      // One that another daemon's sweep has taken, and not decided about yet, counts too.
      const row = possession?.operation === "PUT" ? possession.json<PossessionRow>() : possession?.taken as PossessionRow | undefined;
      const finished = possession?.operation === "REFUSED" ? undefined : row !== undefined && row.reservationId === live.reservationId;
      const used = finished === false ? undefined : await attachedFrom(deps.kv.attach, k.digest, live.reservationId, attachments?.get(k.digest) ?? []);
      const guard = () => deps.fence("the reservation delete");
      // Deleted at the revision observed, so a re-put's fresh reservation is never taken.
      try { await deps.kv.reserve.delete(e.key, { guard, previousSeq: cur.revision }); }
      catch (err) { if (isCasLoss(err)) return; throw err; }
      report.reservationsDeleted++;
      if (finished === false || used === true) return;
      // Another daemon does not wait for this lock, and may have attached the file since the rows were read. The
      // reservation is gone, so no later sweep judges this upload: when they cannot be read again, it is not known.
      const usedNow = await attachedFrom(deps.kv.attach, k.digest, live.reservationId, attachments?.get(k.digest) ?? []).catch(() => undefined);
      if (usedNow === true) return;
      const unconfirmed = finished === true && usedNow === false;
      deps.emit({ event: unconfirmed ? UNCONFIRMED_COMMIT_EVENT : UNDECIDED_COMMIT_EVENT, digest: k.digest, principal: k.principal, lifecycleUid: k.lifecycleUid });
      if (unconfirmed) report.unconfirmedCommits++;
    });
    if (!reached) unsettled.add(k.digest);
  }

  // Pass 2: lapse attachments and the shares made for a lifecycle that is over, and delete old tombstones and the
  // index rows that nothing stands behind.
  const stored = new Map((await deps.kv.attach.scan()).filter(isStored).map((e) => [e.key, e]));
  for (const e of stored.values()) {
    if (e.operation !== "PUT") continue;
    let place: string, digest: string;
    if (isIndexKey(e.key)) {
      try { ({ place, digest } = parseIndexKey(e.key)); } catch { continue; }
      // Not a channel's on a direct store: what holds a file is found by these rows there, also while a daemon of an
      // earlier release is writing the attachment. No such release writes a share.
      if ((deps.direct === undefined || isSharePlace(place)) && !stored.has(attachmentKey(place, digest))) await dropOrphanIndexRow(deps, e.key, now);
      continue;
    }
    try { ({ place, digest } = parseAttachmentKey(e.key)); } catch { continue; }
    if (unsettled.has(digest)) continue;
    await deps.locks.ifFree(digest, async () => {
      // The sweeper holds no `STREAM.MSG.GET` (plan section 1): every point read here is an exact-key scan.
      // The index row goes at the revision read before its attachment, so one a new attachment wrote
      // meanwhile stays. One newer than the attachment belongs to one that is being made again, and stays too.
      const idx = await deps.kv.attach.one(attachmentIndexKey(digest, place));
      const cur = await deps.kv.attach.one(e.key);
      if (cur?.operation !== "PUT") return;
      const live = cur.json<AttachmentRow>();
      const dropIndex = async (what: string) => { if (idx?.operation === "PUT" && idx.revision < cur.revision) await dropIndexRow(deps.kv.attach, (at) => deps.kv.attach.one(at), place, digest, idx.revision, () => deps.fence(what)); };
      if (live.state === "attached" && !live.pinned && (live.expiresAt <= now || (live.share !== undefined && await deps.over?.(live.share.to)))) {
        // Tombstone first, then drop its index row (plan obligation 1, S19): an expired row is not a
        // live attachment, so its bytes are reclaimed on schedule while fetch still says `artifact expired`.
        await deps.kv.attach.update(e.key, { ...live, state: "expired", expiresAt: now + ARTIFACT_ATTACHMENT_TTL_MS }, cur.revision, () => deps.fence("the attachment tombstone"));
        await dropIndex("the tombstone's index row delete");
        report.tombstoned++;
      } else if (live.state === "expired" && live.expiresAt <= now) {
        if (!(await deleteAt(deps.kv.attach, e.key, cur.revision, deps.fence, "the tombstone delete"))) return;
        await dropIndex("the tombstone's index row delete");
        report.tombstonesDeleted++;
      } else if (live.state === "expired" && live.share !== undefined) {
        // The daemon that ended this share stopped before its index row went. No share is made here again.
        await dropIndex("the ended share's index row delete");
      }
    });
  }

  // A direct store reclaims through its own passes, claim first.
  if (deps.direct !== undefined) {
    report.direct = await deps.direct(now, { ifFree: async (digest, work) => (unsettled.has(digest) ? undefined : deps.locks.ifFree(digest, work)) }, deps.over);
    return report;
  }

  const committed = await reclaim(deps, report);

  // Pass 5: blocks of uploads that nothing will commit.
  const { uploads } = deps.objects, { holdsUpload } = deps;
  if (uploads === undefined || holdsUpload === undefined) return report;
  const listed = await uploads.list(), ids = new Set(listed.map((u) => u.uploadId));
  for (const id of unheld.keys()) if (!ids.has(id) || holdsUpload(id)) unheld.delete(id);
  for (const { digest, uploadId } of listed) {
    if (holdsUpload(uploadId)) continue;
    const since = unheld.get(uploadId) ?? now;
    unheld.set(uploadId, since);
    if (now - since < UNHELD_UPLOAD_MS && !committed.has(uploadId) && (await uploads.endsAt(digest, uploadId) ?? Infinity) > now) continue;
    await deps.locks.run(digest, async () => {
      if (holdsUpload(uploadId)) return;
      // Nothing commits it any more, so the two reads can't miss a commit that is under way.
      const committing = await reserved(deps, digest), record = await uploads.record(digest);
      if (record === "unknown" || (record !== "absent" && record.uploadId === uploadId)) return;
      if (record === "absent" && committing) return;
      await uploads.remove(digest, uploadId, deps.fence);
      unheld.delete(uploadId);
      report.uploadsRemoved++;
    });
  }
  return report;
}

/** Let the deletion markers expire that an earlier version left for good, except those of the last two days. */
export async function expireOldMarkers(deps: Pick<SweepDeps, "kv" | "fence" | "now">): Promise<number> {
  const now = deps.now?.() ?? Date.now(), guard = () => deps.fence("the old deletion marker");
  let written = 0;
  for (const rows of [deps.kv.attach, deps.kv.possess, deps.kv.reserve]) written += await rows.expireOldMarkers(now, guard);
  return written;
}

/** Run {@link sweepOnce} every `intervalMs` while `current()` names an installed set and a bound
 *  generation, one sweep at a time, with the ages of the uploads it found under that hold of the lease. A
 *  pass that fails part way is finished by the next one. After the first one over a set, and every `tidyMs`
 *  from then on, {@link expireOldMarkers} runs. Returns the function that stops it, with `settled()`: the
 *  pass running now (on whichever set it began with), finished. */
export function startSweeps(opts: {
  intervalMs: number;
  tidyMs?: number;
  current: () => (Omit<SweepDeps, "emit" | "now"> & { emit: SweepDeps["emit"]; unheld?: Map<string, number> }) | undefined;
  log: (line: string) => void;
}): (() => void) & { settled: () => Promise<void> } {
  let pass: Promise<void> | undefined;
  const tidied = new WeakMap<IndexSet, number>(), tidyMs = opts.tidyMs ?? ARTIFACT_INDEX_MARKER_TTL_MS;
  const timer = setInterval(() => {
    const deps = opts.current();
    if (pass !== undefined || deps === undefined) return;
    pass = sweepOnce(deps, deps.unheld)
      .then(async () => {
        const last = tidied.get(deps.kv), now = performance.now();
        if (last !== undefined && now - last < tidyMs) return;
        await expireOldMarkers(deps);
        tidied.set(deps.kv, now);
      })
      .catch((e: unknown) => opts.log(`! artifacts: the sweep stopped part way (${(e as Error).message}); the next pass finishes it`))
      .finally(() => { pass = undefined; });
  }, opts.intervalMs);
  timer.unref?.();
  return Object.assign(() => clearInterval(timer), { settled: async () => { await pass; } });
}
