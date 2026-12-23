/**
 * The artifacts sweep (A1, plan section 6). Runs on the `artifact-sweeper` connection of the lease
 * holder only, every pass under the per-digest lock the request path also takes, and re-checks the serve
 * fence before every write. Each step is a delete keyed by digest, so a crash between any two is
 * finished by the next pass. Passes 1 and 2 leave a digest that a request holds to the next sweep: on a store
 * that takes bytes directly, that request may wait for the store for any time. Where pass 1 left a lapsed
 * reservation, a direct store's own passes leave the digest too, or they would delete the rows that its audit
 * event is judged by.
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
 *     first, then its index row (S19).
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
import { ARTIFACT_ATTACHMENT_TTL_MS, ARTIFACT_STAGE_TTL_MS, isCasLoss, type ArtifactStoreSpace } from "@cotal-ai/core";
import { isStored, type IndexEntry, type IndexSet } from "./artifact-index-rows.js";
import { deleteAt } from "./artifact-direct-index.js";
import { attachmentIndexKey, attachmentKey, digestIndexFilter, digestOfToken, digestPrincipalFilter, indexKeyPlace, isIndexKey, parseAttachmentKey, shareHoldKey, sharePlace } from "./artifact-keys.js";
import { attachedFrom, attachmentsByDigest, channelHolds, type AttachmentRow, type PossessionRow, type ReservationRow, type ShareHold } from "./artifact-index.js";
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

/** One sweep, all four passes. */
export async function sweepOnce(deps: SweepDeps): Promise<SweepReport> {
  const now = deps.now?.() ?? Date.now();
  const report: SweepReport = { tombstoned: 0, tombstonesDeleted: 0, reservationsDeleted: 0, unconfirmedCommits: 0, digestsReclaimed: 0 };

  // Before pass 1: what stands beside a share for an older daemon goes once the share is over. Without a share it
  // stays for as long as a daemon that lost its lease could still have the share's write under way.
  const reserved = await deps.kv.reserve.live(), held = new Map(reserved.map((e) => [e.key, e]));
  for (const e of reserved) {
    const k = splitPrincipalKey(e.key), ref = e.json<ReservationRow>().heldFor;
    if (k === undefined || ref === undefined) continue;
    await deps.locks.ifFree(k.digest, async () => {
      const cur = await deps.kv.reserve.one(e.key), row = await deps.kv.attach.one(attachmentKey(sharePlace(ref), k.digest));
      if (cur?.operation !== "PUT" || row?.operation === "REFUSED") return;
      if (row?.operation !== "PUT" && now - cur.json<ShareHold>().heldSince < ARTIFACT_STAGE_TTL_MS) return;
      const at = row?.operation === "PUT" ? row.json<AttachmentRow>() : undefined;
      const stands = at?.state === "attached" && at.expiresAt > now && at.share !== undefined && shareHoldKey(k.digest, at.share.from, ref) === e.key;
      if (!stands) await deleteAt(deps.kv.reserve, e.key, cur.revision, deps.fence, "the ended share's hold");
    });
  }

  // Pass 1: lapsed reservations.
  const lapsed = reserved.filter((e) => { const r = e.json<ReservationRow>(); return r.heldFor === undefined && r.deadline <= now; });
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
      // A direct store deletes at the revision observed, so a re-put's fresh hold is never taken.
      if (deps.direct !== undefined) {
        try { await deps.kv.reserve.delete(e.key, { guard, previousSeq: cur.revision }); }
        catch (err) { if (isCasLoss(err)) return; throw err; }
      } else await deps.kv.reserve.delete(e.key, { guard });
      report.reservationsDeleted++;
      if (finished === false || used === true) return;
      const unconfirmed = finished === true && used === false;
      deps.emit({ event: unconfirmed ? UNCONFIRMED_COMMIT_EVENT : UNDECIDED_COMMIT_EVENT, digest: k.digest, principal: k.principal, lifecycleUid: k.lifecycleUid });
      if (unconfirmed) report.unconfirmedCommits++;
    });
    if (!reached) unsettled.add(k.digest);
  }

  // Pass 2: lapse attachments, and delete old tombstones.
  for (const e of await deps.kv.attach.live()) {
    if (isIndexKey(e.key)) continue;
    let place: string, digest: string;
    try { ({ place, digest } = parseAttachmentKey(e.key)); } catch { continue; }
    await deps.locks.ifFree(digest, async () => {
      // The sweeper holds no `STREAM.MSG.GET` (plan section 1): every point read here is an exact-key scan.
      const cur = await deps.kv.attach.one(e.key);
      if (cur?.operation !== "PUT") return;
      const live = cur.json<AttachmentRow>();
      // The index row goes at the revision read before its channel row changed, so one a new attachment
      // wrote meanwhile stays.
      const indexKey = attachmentIndexKey(digest, place);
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
      } else if (live.state === "attached" && live.share !== undefined) {
        // The hold beside it is missing after a cut, and is a losing attempt's when two daemons made the share at once.
        const ref = place.slice("=to.".length), hold = shareHoldKey(digest, live.share.from, ref);
        const right = (e: IndexEntry | undefined) => {
          const h = e?.operation === "PUT" ? e.json<ShareHold>() : undefined;
          return h?.heldFor === ref && h.deadline === live.expiresAt && h.pointerEpoch === live.objectEpoch;
        };
        if (right(held.get(hold))) return;
        const at = await deps.kv.reserve.one(hold);
        // A value that cannot be read keeps the bytes as it stands.
        if (right(at) || at?.operation === "REFUSED") return;
        const row = { deadline: live.expiresAt, heldSince: now, reservationId: ref, heldFor: ref, ...(live.objectEpoch === undefined ? {} : { pointerEpoch: live.objectEpoch }) } satisfies ShareHold;
        try { await deps.kv.reserve.put(hold, row, { guard: () => deps.fence("the share's hold"), previousSeq: at?.revision ?? 0 }); }
        catch (err) { if (!isCasLoss(err)) throw err; }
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
      for (const p of await deps.kv.possess.live(digestPrincipalFilter(digest)))
        await deps.kv.possess.delete(p.key, { guard: () => deps.fence("the possession row delete") });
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
