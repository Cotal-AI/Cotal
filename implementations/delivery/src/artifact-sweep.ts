/**
 * The artifacts sweep (A1, plan section 6). Runs on the `artifact-sweeper` connection of the lease
 * holder only, every pass under the per-digest lock the request path also takes, and re-checks the serve
 * fence before every write. Each step is a delete keyed by digest, so a crash between any two is
 * finished by the next pass. Passes 1 and 2 leave a digest that a request holds to the next sweep: on a store
 * that takes bytes directly, that request may wait for the store for any time. Where pass 2 left a lapsed
 * reservation, a direct store's own passes leave the digest too, or they would delete the rows that its audit
 * event is judged by.
 *
 *  1. An attachment past `expiresAt` and not pinned becomes a tombstone (`state: expired`), so the next
 *     fetch says `artifact expired`; a tombstone 14 days past its own `expiresAt` is deleted, channel row
 *     first, then its index row (S19).
 *  2. A reservation past its deadline is deleted. It emits `artifact.unconfirmed-commit` only when that
 *     principal's possession row carries the same `reservationId` (S20): the commit finished and its
 *     own confirm never arrived. On a store that takes bytes directly the event is the same, and the
 *     delete is made at the revision this pass read, so a re-put's fresh reservation is never taken.
 *  3 and 4. A digest the store holds anything for, or with possession rows, that has no live attachment
 *     and no live reservation, is reclaimed: its possession rows, then its commit record, then its
 *     bytes. Absence is read by two completeness-proven scans under the lock: the digest index
 *     `=d.<digestToken>.>` and the reservation family `<digestToken>.>`. A channel row whose index row is
 *     missing holds its digest too, from one scan of the channel rows before these passes. A store that
 *     takes bytes directly runs its own passes here instead (`artifact-direct-sweep.ts`), claim first.
 *
 *  5. An upload the store took block by block (`ArtifactStoreSpace.uploads`) that this daemon does not hold, and
 *     that is not the one its digest's commit record names, loses its blocks. Without a commit record a stored
 *     reservation keeps them, because a commit may be between the two. A record the store can't vouch for keeps them too, until the
 *     digest itself is reclaimed.
 *
 * A refused value (`artifact-index-rows.ts`) on an attachment or a reservation keeps bytes, because the
 * row it stands in for may have held them. The sweep deletes only rows of the service's own, so it keeps
 * them until a new row replaces the value.
 *
 * The sweep reaches the bytes only through the artifact store it is handed: its inventory, and its
 * two removal steps. It reads no object bytes and writes none.
 */
import { ARTIFACT_ATTACHMENT_TTL_MS, ARTIFACT_INDEX_MARKER_TTL_MS, isCasLoss, type ArtifactStoreSpace } from "@cotal-ai/core";
import { isStored, type IndexSet } from "./artifact-index-rows.js";
import { deleteAt } from "./artifact-direct-index.js";
import { attachmentIndexKey, attachmentKey, digestIndexFilter, digestOfToken, digestPrincipalFilter, indexKeyChannel, isIndexKey, parseAttachmentKey } from "./artifact-keys.js";
import { channelHolds, type AttachmentRow, type PossessionRow, type ReservationRow } from "./artifact-index.js";
import type { DigestLocks } from "./artifact-verbs.js";
import type { DirectSweepReport } from "./artifact-direct-sweep.js";

/** The audit event a lapsed reservation of a finished commit emits. */
export const UNCONFIRMED_COMMIT_EVENT = "artifact.unconfirmed-commit";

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
  /** Whether this daemon still holds an upload. Absent: pass 5 does not run, and no upload's blocks go. */
  holdsUpload?: (uploadId: string) => boolean;
  /** One `artifact.unconfirmed-commit` event. */
  emit: (event: { event: typeof UNCONFIRMED_COMMIT_EVENT; digest: string; principal: string; lifecycleUid: string }) => void;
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
  uploadsRemoved: number;
  direct?: DirectSweepReport;
}

/** The digest a possession or reservation key names, and its principal and lifecycle. */
function splitPrincipalKey(key: string): { digest: string; principal: string; lifecycleUid: string } | undefined {
  const parts = key.split(".");
  if (parts.length !== 4) return undefined;
  try { return { digest: digestOfToken(parts[0]!), principal: `${parts[1]}.${parts[2]}`, lifecycleUid: parts[3]! }; }
  catch { return undefined; }
}

/** One sweep, every pass. */
export async function sweepOnce(deps: SweepDeps): Promise<SweepReport> {
  const now = deps.now?.() ?? Date.now();
  const report: SweepReport = { tombstoned: 0, tombstonesDeleted: 0, reservationsDeleted: 0, unconfirmedCommits: 0, digestsReclaimed: 0, uploadsRemoved: 0 };

  // Pass 1: lapse attachments, and delete old tombstones.
  for (const e of await deps.kv.attach.live()) {
    if (isIndexKey(e.key)) continue;
    let channel: string, digest: string;
    try { ({ channel, digest } = parseAttachmentKey(e.key)); } catch { continue; }
    await deps.locks.ifFree(digest, async () => {
      // The sweeper holds no `STREAM.MSG.GET` (plan section 1): every point read here is an exact-key scan.
      const cur = await deps.kv.attach.one(e.key);
      if (cur?.operation !== "PUT") return;
      const live = cur.json<AttachmentRow>();
      // The index row goes at the revision read before its channel row changed, so one a new attachment
      // wrote meanwhile stays.
      const indexKey = attachmentIndexKey(digest, channel);
      const idx = await deps.kv.attach.one(indexKey);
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
      }
    });
  }

  // Pass 2: lapsed reservations.
  const unsettled = new Set<string>();
  for (const e of await deps.kv.reserve.live()) {
    const k = splitPrincipalKey(e.key);
    if (k === undefined || e.json<ReservationRow>().deadline > now) continue;
    let reached = false;
    await deps.locks.ifFree(k.digest, async () => {
      reached = true;
      const cur = await deps.kv.reserve.one(e.key);
      if (cur?.operation !== "PUT") return;
      const live = cur.json<ReservationRow>();
      if (live.deadline > now) return;
      const possession = await deps.kv.possess.one(e.key);
      const held = possession?.operation === "PUT" ? possession.json<PossessionRow>() : undefined;
      const guard = () => deps.fence("the reservation delete");
      // A direct store deletes at the revision observed, so a re-put's fresh hold is never taken.
      if (deps.direct !== undefined) {
        try { await deps.kv.reserve.delete(e.key, { guard, previousSeq: cur.revision }); }
        catch (err) { if (isCasLoss(err)) return; throw err; }
      } else await deps.kv.reserve.delete(e.key, { guard });
      report.reservationsDeleted++;
      if (held?.reservationId === live.reservationId) {
        deps.emit({ event: UNCONFIRMED_COMMIT_EVENT, digest: k.digest, principal: k.principal, lifecycleUid: k.lifecycleUid });
        report.unconfirmedCommits++;
      }
    });
    if (!reached) unsettled.add(k.digest);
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
        let channel: string;
        try { channel = indexKeyChannel(digest, idx.key); } catch { continue; }
        const row = await deps.kv.attach.one(attachmentKey(channel, digest));
        // An expired tombstone holds nothing: only an `attached` row, or a refused one, keeps the bytes.
        if (row?.operation === "REFUSED" || (row?.operation === "PUT" && row.json<AttachmentRow>().state === "attached")) return;
        // One written again since the scan belongs to an attachment being made: judge the digest next pass.
        if (idx.operation === "PUT" && !(await deleteAt(deps.kv.attach, idx.key, idx.revision, deps.fence, "the orphan index delete"))) return;
      }
      if (holds.has(digest) || (await deps.kv.reserve.scan(digestPrincipalFilter(digest))).some(isStored)) return;
      await deps.hold?.("reclaim-decided", digest);
      for (const p of await deps.kv.possess.live(digestPrincipalFilter(digest)))
        await deps.kv.possess.delete(p.key, { guard: () => deps.fence("the possession row delete") });
      // The store runs the fence immediately before each removal's effect (E18).
      await deps.objects.removeRecord(digest, deps.fence);
      await deps.hold?.("between-purges", digest);
      await deps.objects.removeBytes(digest, deps.fence);
      report.digestsReclaimed++;
    });
  }

  // Pass 5: blocks of uploads that nothing will commit.
  const { uploads } = deps.objects, { holdsUpload } = deps;
  if (uploads === undefined || holdsUpload === undefined) return report;
  for (const { digest, uploadId } of await uploads.list()) {
    await deps.locks.run(digest, async () => {
      if (holdsUpload(uploadId)) return;
      const record = await uploads.record(digest);
      if (record === "unknown" || (record !== "absent" && record.uploadId === uploadId)) return;
      if (record === "absent" && (await deps.kv.reserve.scan(digestPrincipalFilter(digest))).some(isStored)) return;
      await uploads.remove(digest, uploadId, deps.fence);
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
 *  generation, one sweep at a time. A pass that fails part way is finished by the next one. After the first
 *  one over a set, and every `tidyMs` from then on, {@link expireOldMarkers} runs. Returns the
 *  function that stops it, with `settled()`: the pass running now (on whichever set it began with),
 *  finished. */
export function startSweeps(opts: {
  intervalMs: number;
  tidyMs?: number;
  current: () => (Omit<SweepDeps, "emit" | "now"> & { emit: SweepDeps["emit"] }) | undefined;
  log: (line: string) => void;
}): (() => void) & { settled: () => Promise<void> } {
  let pass: Promise<void> | undefined;
  const tidied = new WeakMap<IndexSet, number>(), tidyMs = opts.tidyMs ?? ARTIFACT_INDEX_MARKER_TTL_MS;
  const timer = setInterval(() => {
    const deps = opts.current();
    if (pass !== undefined || deps === undefined) return;
    pass = sweepOnce(deps)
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
