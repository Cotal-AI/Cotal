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
 *     `artifact.undecided-commit` instead. On a store that takes bytes directly the events are the same,
 *     and the delete is made at the revision this pass read, so a re-put's fresh reservation is never taken.
 *  2. An attachment past `expiresAt` and not pinned becomes a tombstone (`state: expired`), so the next
 *     fetch says `artifact expired`; a tombstone 14 days past its own `expiresAt` is deleted, channel row
 *     first, then its index row (S19). An index row with nothing stored in its attachment's place is deleted
 *     too: a daemon that stops between the two leaves it.
 *  3 and 4. A digest the store holds anything for, or with possession rows, that has no live attachment
 *     and no live reservation, is reclaimed: its possession rows, then its commit record, then its
 *     bytes. Absence is read by two completeness-proven scans under the lock: the digest index
 *     `=d.<digestToken>.>` and the reservation family `<digestToken>.>`. A channel row whose index row is
 *     missing holds its digest too, from one scan of the channel rows before these passes. A store that
 *     takes bytes directly runs its own passes here instead (`artifact-direct-sweep.ts`), claim first.
 *
 * A refused value (`artifact-index-rows.ts`) on an attachment or a reservation keeps bytes, because the
 * row it stands in for may have held them. The sweep deletes only rows of the service's own, so it keeps
 * them until a new row replaces the value.
 *
 * The sweep reaches the bytes only through the artifact store it is handed: its inventory, and its
 * two removal steps. It reads no object bytes and writes none.
 */
import { ARTIFACT_ATTACHMENT_TTL_MS, isCasLoss, type ArtifactStoreSpace } from "@cotal-ai/core";
import { isStored, type IndexEntry, type IndexSet } from "./artifact-index-rows.js";
import { deleteAt } from "./artifact-direct-index.js";
import { attachmentIndexKey, attachmentKey, digestIndexFilter, digestOfToken, digestPrincipalFilter, indexKeyPlace, isIndexKey, parseAttachmentKey, parseIndexKey } from "./artifact-keys.js";
import { attachedFrom, attachmentsByDigest, channelHolds, type AttachmentRow, type PossessionRow, type ReservationRow } from "./artifact-index.js";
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
  direct?: (now: number, locks: Pick<DigestLocks, "ifFree">) => Promise<DirectSweepReport>;
  /** One audit event for a lapsed reservation. */
  emit: (event: { event: typeof UNCONFIRMED_COMMIT_EVENT | typeof UNDECIDED_COMMIT_EVENT; digest: string; principal: string; lifecycleUid: string }) => void;
  now?: () => number;
  /** Ordered test barriers, awaited under the digest lock: after the reclaim decision, and between the
   *  commit record's removal and the bytes'. Absent in a running daemon. */
  hold?: (point: "reclaim-decided" | "between-purges", digest: string) => Promise<void>;
}

export interface SweepReport {
  tombstoned: number;
  tombstonesDeleted: number;
  reservationsDeleted: number;
  unconfirmedCommits: number;
  digestsReclaimed: number;
  direct?: DirectSweepReport;
}

/** The digest a possession or reservation key names, and its principal and lifecycle. */
function splitPrincipalKey(key: string): { digest: string; principal: string; lifecycleUid: string } | undefined {
  const parts = key.split(".");
  if (parts.length !== 4) return undefined;
  try { return { digest: digestOfToken(parts[0]!), principal: `${parts[1]}.${parts[2]}`, lifecycleUid: parts[3]! }; }
  catch { return undefined; }
}

/** Delete an index row whose attachment is not stored. A refused value in the attachment's place counts as one. */
async function dropOrphanIndexRow(deps: SweepDeps, key: string): Promise<void> {
  let place: string, digest: string;
  try { ({ place, digest } = parseIndexKey(key)); } catch { return; }
  await deps.locks.ifFree(digest, async () => {
    // The index row first: one written again after this read is another revision, and stays.
    const idx = await deps.kv.attach.one(key);
    if (idx?.operation !== "PUT" || isStored(await deps.kv.attach.one(attachmentKey(place, digest)))) return;
    await deleteAt(deps.kv.attach, key, idx.revision, deps.fence, "the orphan index row delete");
  });
}

/** Take the possessions of `digest` away before its bytes, or answer false because it is in use again. Until its own
 *  serving ends, another daemon may attach this file or put it again, and it does not wait for this lock. It writes
 *  an index row or a reservation first and reads or writes the possession after that. So the possessions go first
 *  here, and then those rows are read again: either that daemon finds no possession and takes its attachment back,
 *  or its row is seen here and the possessions are written back. */
async function claim(deps: SweepDeps, digest: string): Promise<boolean> {
  const { attach, possess, reserve } = deps.kv;
  const taken: { from: IndexEntry; marker: number }[] = [];
  let free = true;
  for (const from of await possess.live(digestPrincipalFilter(digest))) {
    try { taken.push({ from, marker: await possess.delete(from.key, { guard: () => deps.fence("the possession row delete"), previousSeq: from.revision }) }); }
    catch (err) { if (!isCasLoss(err)) throw err; free = false; break; }
  }
  // The index rows that were here before are deleted by now; a refused value is none and keeps no bytes.
  if (free && (await attach.live(digestIndexFilter(digest))).length === 0 && !(await reserve.scan(digestPrincipalFilter(digest))).some(isStored)) return true;
  for (const { from, marker } of taken) {
    try { await possess.put(from.key, from.json<PossessionRow>(), { guard: () => deps.fence("the possession row put back"), previousSeq: marker }); }
    catch (err) { if (!isCasLoss(err)) throw err; }
  }
  return false;
}

/** One sweep, all four passes. */
export async function sweepOnce(deps: SweepDeps): Promise<SweepReport> {
  const now = deps.now?.() ?? Date.now();
  const report: SweepReport = { tombstoned: 0, tombstonesDeleted: 0, reservationsDeleted: 0, unconfirmedCommits: 0, digestsReclaimed: 0 };

  // Pass 1: lapsed reservations.
  const lapsed = (await deps.kv.reserve.live()).filter((e) => e.json<ReservationRow>().deadline <= now);
  const attachments = lapsed.length === 0 ? undefined : await attachmentsByDigest(deps.kv.attach);
  const unsettled = new Set<string>();
  for (const e of lapsed) {
    const k = splitPrincipalKey(e.key);
    if (k === undefined) continue;
    let reached = false;
    await deps.locks.ifFree(k.digest, async () => {
      reached = true;
      const cur = await deps.kv.reserve.one(e.key);
      if (cur?.operation !== "PUT") return;
      const live = cur.json<ReservationRow>();
      if (live.deadline > now) return;
      const possession = await deps.kv.possess.one(e.key, { anyStore: true });
      const finished = possession?.operation === "REFUSED" ? undefined
        : possession?.operation === "PUT" && possession.json<PossessionRow>().reservationId === live.reservationId;
      const used = finished === false ? undefined : await attachedFrom(deps.kv.attach, k.digest, live.reservationId, attachments?.get(k.digest) ?? []);
      const guard = () => deps.fence("the reservation delete");
      // Deleted at the revision observed, so a re-put's fresh reservation is never taken.
      try { await deps.kv.reserve.delete(e.key, { guard, previousSeq: cur.revision }); }
      catch (err) { if (isCasLoss(err)) return; throw err; }
      report.reservationsDeleted++;
      if (finished === false || used === true) return;
      // Another daemon does not wait for this lock, and may have attached the file since the rows were read. The
      // reservation is gone, so where they cannot be read again the first answer stands.
      const usedNow = await attachedFrom(deps.kv.attach, k.digest, live.reservationId, attachments?.get(k.digest) ?? []).catch(() => used);
      if (usedNow === true) return;
      const unconfirmed = finished === true && usedNow === false;
      deps.emit({ event: unconfirmed ? UNCONFIRMED_COMMIT_EVENT : UNDECIDED_COMMIT_EVENT, digest: k.digest, principal: k.principal, lifecycleUid: k.lifecycleUid });
      if (unconfirmed) report.unconfirmedCommits++;
    });
    if (!reached) unsettled.add(k.digest);
  }

  // Pass 2: lapse attachments, and delete old tombstones and the index rows that nothing stands behind.
  const stored = new Map((await deps.kv.attach.scan()).filter(isStored).map((e) => [e.key, e]));
  for (const e of stored.values()) {
    if (e.operation !== "PUT") continue;
    let place: string, digest: string;
    if (isIndexKey(e.key)) {
      try { ({ place, digest } = parseIndexKey(e.key)); } catch { continue; }
      if (!stored.has(attachmentKey(place, digest))) await dropOrphanIndexRow(deps, e.key);
      continue;
    }
    try { ({ place, digest } = parseAttachmentKey(e.key)); } catch { continue; }
    if (unsettled.has(digest)) continue;
    await deps.locks.ifFree(digest, async () => {
      // The sweeper holds no `STREAM.MSG.GET` (plan section 1): every point read here is an exact-key scan.
      // The index row goes at the revision read before its attachment, so one a new attachment wrote
      // meanwhile stays.
      const indexKey = attachmentIndexKey(digest, place);
      const idx = await deps.kv.attach.one(indexKey);
      const cur = await deps.kv.attach.one(e.key);
      if (cur?.operation !== "PUT") return;
      const live = cur.json<AttachmentRow>();
      const dropIndexRow = async (what: string) => { if (idx?.operation === "PUT") await deleteAt(deps.kv.attach, indexKey, idx.revision, deps.fence, what); };
      if (live.state === "attached" && !live.pinned && live.expiresAt <= now) {
        // Tombstone first, then drop its index row (plan obligation 1, S19): an expired row is not a
        // live attachment, so its bytes are reclaimed on schedule while fetch still says `artifact expired`.
        await deps.kv.attach.update(e.key, { ...live, state: "expired", expiresAt: now + ARTIFACT_ATTACHMENT_TTL_MS }, cur.revision, () => deps.fence("the attachment tombstone"));
        await dropIndexRow("the tombstone's index row delete");
        report.tombstoned++;
      } else if (live.state === "expired" && live.expiresAt <= now) {
        if (!(await deleteAt(deps.kv.attach, e.key, cur.revision, deps.fence, "the tombstone delete"))) return;
        await dropIndexRow("the tombstone's index row delete");
        report.tombstonesDeleted++;
      } else if (live.state === "expired" && live.share !== undefined) {
        // The daemon that ended this share stopped before its index row went. No share is made here again.
        await dropIndexRow("the ended share's index row delete");
      }
    });
  }

  // A direct store reclaims through its own passes, claim first.
  if (deps.direct !== undefined) {
    report.direct = await deps.direct(now, { ifFree: async (digest, work) => (unsettled.has(digest) ? undefined : deps.locks.ifFree(digest, work)) });
    return report;
  }

  // Passes 3 and 4: every digest anything names, reclaimed when nothing live holds it.
  const candidates = new Set<string>();
  for (const e of await deps.kv.possess.live()) { const k = splitPrincipalKey(e.key); if (k) candidates.add(k.digest); }
  for (const d of await deps.objects.digests()) candidates.add(d);
  const holds = await channelHolds(deps.kv.attach);
  for (const digest of candidates) {
    await deps.locks.run(digest, async () => {
      const attached = (await deps.kv.attach.scan(digestIndexFilter(digest))).filter(isStored);
      for (const idx of attached) {
        // An index row whose channel row is not live is an orphan (S19): delete it, then judge again.
        let place: string;
        try { place = indexKeyPlace(digest, idx.key); } catch { continue; }
        const row = await deps.kv.attach.one(attachmentKey(place, digest));
        // An expired tombstone holds nothing: only an `attached` row, or a refused one, keeps the bytes.
        if (row?.operation === "REFUSED" || (row?.operation === "PUT" && row.json<AttachmentRow>().state === "attached")) return;
        // One written again since the scan belongs to an attachment being made: judge the digest next pass.
        if (idx.operation === "PUT" && !(await deleteAt(deps.kv.attach, idx.key, idx.revision, deps.fence, "the orphan index delete"))) return;
      }
      if (holds.has(digest) || (await deps.kv.reserve.scan(digestPrincipalFilter(digest))).some(isStored)) return;
      await deps.hold?.("reclaim-decided", digest);
      if (!(await claim(deps, digest))) return;
      // The store runs the fence immediately before each removal's effect (E18).
      await deps.objects.removeRecord(digest, deps.fence);
      await deps.hold?.("between-purges", digest);
      await deps.objects.removeBytes(digest, deps.fence);
      report.digestsReclaimed++;
    });
  }
  return report;
}

/** Run {@link sweepOnce} every `intervalMs` while `current()` names an installed set and a bound
 *  generation, one sweep at a time. A pass that fails part way is finished by the next one. Returns the
 *  function that stops it, with `settled()`: the pass running now (on whichever set it began with),
 *  finished. */
export function startSweeps(opts: {
  intervalMs: number;
  current: () => (Omit<SweepDeps, "emit" | "now"> & { emit: SweepDeps["emit"] }) | undefined;
  log: (line: string) => void;
}): (() => void) & { settled: () => Promise<void> } {
  let pass: Promise<void> | undefined;
  const timer = setInterval(() => {
    const deps = opts.current();
    if (pass !== undefined || deps === undefined) return;
    pass = sweepOnce(deps)
      .then(() => undefined, (e: unknown) => opts.log(`! artifacts: the sweep stopped part way (${(e as Error).message}); the next pass finishes it`))
      .finally(() => { pass = undefined; });
  }, opts.intervalMs);
  timer.unref?.();
  return Object.assign(() => clearInterval(timer), { settled: async () => { await pass; } });
}
