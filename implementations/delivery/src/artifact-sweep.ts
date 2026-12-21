/**
 * The artifacts sweep (A1, plan section 6). Runs on the `artifact-sweeper` connection of the lease
 * holder only, every pass under the per-digest lock the request path also takes, and re-checks the serve
 * fence before every write. Each step is a delete keyed by digest, so a crash between any two is
 * finished by the next pass.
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
 *     `=d.<digestToken>.>` and the reservation family `<digestToken>.>`. A store that takes bytes
 *     directly runs its own passes here instead (`artifact-direct-sweep.ts`), claim first.
 *
 *  0. An attachment attempt past `expiresAt` lapses: its row moves to `lapsed`, then its hold on the
 *     digest goes (hold row, then index row), then its sender row. An ended attempt row is deleted
 *     {@link ATTEMPT_ENDED_KEEP_MS} after it ended. Pass 0 runs first, so a lapsed attempt holds nothing
 *     when the reclaim passes judge its digest.
 *
 * The sweep reaches the bytes only through the artifact store it is handed: its inventory, and its
 * two removal steps. It reads no object bytes and writes none.
 */
import type { KV } from "@nats-io/kv";
import { ARTIFACT_ATTACHMENT_TTL_MS, isCasLoss, liveKvEntries, type ArtifactStoreSpace } from "@cotal-ai/core";
import {
  ATTEMPT_ROW_FILTER, attachmentIndexKey, attachmentKey, attemptHolder, attemptSenderKey, digestIndexFilter, digestOfToken,
  digestPrincipalFilter, indexKeyChannel, isIndexKey, parseAttachmentKey,
} from "./artifact-keys.js";
import type { AttachmentRow, AttemptRow, PossessionRow, ReservationRow } from "./artifact-index.js";
import type { DigestLocks } from "./artifact-verbs.js";
import type { DirectSweepReport } from "./artifact-direct-sweep.js";

/** The audit event a lapsed reservation of a finished commit emits. */
export const UNCONFIRMED_COMMIT_EVENT = "artifact.unconfirmed-commit";

/** How long an ended attempt row is kept, so its sender can still read `cancelled` or `lapsed`. */
export const ATTEMPT_ENDED_KEEP_MS = 14 * 24 * 60 * 60 * 1000;

export interface SweepDeps {
  space: string;
  /** The space's artifact store, opened over the sweeper's handles. */
  objects: ArtifactStoreSpace;
  kv: { attach: KV; possess: KV; reserve: KV };
  locks: DigestLocks;
  /** Throws when the serving generation this sweep runs under has ended. Called immediately before
   *  every write (E18). */
  fence: (what: string) => void;
  /** On a direct store, its passes (`artifact-direct-sweep.ts`), run in place of passes 3 and 4. */
  direct?: (now: number) => Promise<DirectSweepReport>;
  /** One `artifact.unconfirmed-commit` event. */
  emit: (event: { event: typeof UNCONFIRMED_COMMIT_EVENT; digest: string; principal: string; lifecycleUid: string }) => void;
  now?: () => number;
  /** Ordered test barriers, awaited under the digest lock: after the reclaim decision, and between the
   *  commit record's removal and the bytes'. Absent in a running daemon. */
  hold?: (point: "reclaim-decided" | "between-purges", digest: string) => Promise<void>;
}

export interface SweepReport {
  attemptsLapsed: number;
  attemptsDeleted: number;
  tombstoned: number;
  tombstonesDeleted: number;
  reservationsDeleted: number;
  unconfirmedCommits: number;
  digestsReclaimed: number;
  direct?: DirectSweepReport;
}

const enc = new TextEncoder();
const json = <T>(e: { json<U>(): U }): T | undefined => { try { return e.json<T>(); } catch { return undefined; } };

/** One key's live entry, by a completeness-proven scan filtered to exactly that key. The sweeper holds
 *  no `STREAM.MSG.GET` (plan section 1), so every point read here is an exact-key ordered scan. */
async function liveOne(kv: KV, key: string): Promise<{ value: Uint8Array; revision: number; json<U>(): U } | undefined> {
  const hits = (await liveKvEntries(kv, key)).filter((e) => e.key === key);
  return hits[0];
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
  const report: SweepReport = { attemptsLapsed: 0, attemptsDeleted: 0, tombstoned: 0, tombstonesDeleted: 0, reservationsDeleted: 0, unconfirmedCommits: 0, digestsReclaimed: 0 };

  // Pass 0: lapse attempts past their expiry, and delete old ended ones.
  for (const e of await liveKvEntries(deps.kv.attach, ATTEMPT_ROW_FILTER)) {
    const seen = json<AttemptRow>(e);
    if (seen === undefined || typeof seen.digest !== "string") continue;
    await deps.locks.run(seen.digest, async () => {
      const cur = await liveOne(deps.kv.attach, e.key);
      const row = cur !== undefined ? json<AttemptRow>(cur) : undefined;
      if (cur === undefined || row === undefined) return;
      if ((row.state === "pending" || row.state === "accepted") && row.expiresAt <= now) {
        deps.fence("the attempt's lapse");
        try { await deps.kv.attach.update(e.key, enc.encode(JSON.stringify({ ...row, state: "lapsed", endedAt: now })), cur.revision); }
        catch (err) { if (isCasLoss(err)) return; throw err; }
        if (row.state === "accepted") {
          const holder = attemptHolder(row.attemptId);
          deps.fence("the lapsed attempt's hold delete");
          await deps.kv.attach.delete(attachmentKey(holder, row.digest));
          deps.fence("the lapsed attempt's hold index delete");
          await deps.kv.attach.delete(attachmentIndexKey(row.digest, holder));
        }
        deps.fence("the lapsed attempt's sender row delete");
        await deps.kv.attach.delete(attemptSenderKey({ owner: row.from.owner, actor: row.from.actor, uid: row.from.lifecycleUid }, row.attemptId));
        report.attemptsLapsed++;
      } else if ((row.state === "cancelled" || row.state === "lapsed") && (row.endedAt ?? row.expiresAt) + ATTEMPT_ENDED_KEEP_MS <= now) {
        deps.fence("the ended attempt's delete");
        await deps.kv.attach.delete(e.key);
        report.attemptsDeleted++;
      }
    });
  }

  // Pass 1: lapse attachments, and delete old tombstones.
  for (const e of await liveKvEntries(deps.kv.attach)) {
    if (isIndexKey(e.key)) continue;
    const row = json<AttachmentRow>(e);
    if (row === undefined) continue;
    let channel: string, digest: string;
    try { ({ channel, digest } = parseAttachmentKey(e.key)); } catch { continue; }
    await deps.locks.run(digest, async () => {
      const cur = await liveOne(deps.kv.attach, e.key);
      if (cur === undefined) return;
      const live = json<AttachmentRow>(cur);
      if (live === undefined) return;
      if (live.state === "attached" && !live.pinned && live.expiresAt <= now) {
        // Tombstone first, then drop its index row (plan obligation 1, S19): an expired row is not a
        // live attachment, so its bytes are reclaimed on schedule while fetch still says `artifact expired`.
        deps.fence("the attachment tombstone");
        await deps.kv.attach.update(e.key, enc.encode(JSON.stringify({ ...live, state: "expired", expiresAt: now + ARTIFACT_ATTACHMENT_TTL_MS })), cur.revision);
        deps.fence("the tombstone's index row delete");
        await deps.kv.attach.delete(attachmentIndexKey(digest, channel));
        report.tombstoned++;
      } else if (live.state === "expired" && live.expiresAt <= now) {
        deps.fence("the tombstone delete");
        await deps.kv.attach.delete(e.key);
        deps.fence("the tombstone's index row delete");
        await deps.kv.attach.delete(attachmentIndexKey(digest, channel));
        report.tombstonesDeleted++;
      }
    });
  }

  // Pass 2: lapsed reservations.
  for (const e of await liveKvEntries(deps.kv.reserve)) {
    const k = splitPrincipalKey(e.key);
    const row = json<ReservationRow>(e);
    if (k === undefined || row === undefined || row.deadline > now) continue;
    await deps.locks.run(k.digest, async () => {
      const cur = await liveOne(deps.kv.reserve, e.key);
      if (cur === undefined) return;
      const live = json<ReservationRow>(cur);
      if (live === undefined || live.deadline > now) return;
      const possession = await liveOne(deps.kv.possess, e.key);
      const held = possession !== undefined ? json<PossessionRow>(possession) : undefined;
      deps.fence("the reservation delete");
      // A direct store deletes at the revision observed, so a re-put's fresh hold is never taken.
      if (deps.direct !== undefined) {
        try { await deps.kv.reserve.delete(e.key, { previousSeq: cur.revision }); }
        catch (err) { if (isCasLoss(err)) return; throw err; }
      } else await deps.kv.reserve.delete(e.key);
      report.reservationsDeleted++;
      if (held?.reservationId === live.reservationId) {
        deps.emit({ event: UNCONFIRMED_COMMIT_EVENT, digest: k.digest, principal: k.principal, lifecycleUid: k.lifecycleUid });
        report.unconfirmedCommits++;
      }
    });
  }

  // A direct store reclaims through its own passes, claim first.
  if (deps.direct !== undefined) {
    report.direct = await deps.direct(now);
    return report;
  }

  // Passes 3 and 4: every digest anything names, reclaimed when nothing live holds it.
  const candidates = new Set<string>();
  for (const e of await liveKvEntries(deps.kv.possess)) { const k = splitPrincipalKey(e.key); if (k) candidates.add(k.digest); }
  for (const d of await deps.objects.digests()) candidates.add(d);
  for (const digest of candidates) {
    await deps.locks.run(digest, async () => {
      const attached = await liveKvEntries(deps.kv.attach, digestIndexFilter(digest));
      for (const idx of attached) {
        // An index row whose channel row is not live is an orphan (S19): delete it, then judge again.
        let channel: string;
        try { channel = indexKeyChannel(digest, idx.key); } catch { continue; }
        const row = await liveOne(deps.kv.attach, attachmentKey(channel, digest));
        const live = row !== undefined ? json<AttachmentRow>(row) : undefined;
        // An expired tombstone holds nothing: only an `attached` row keeps the bytes.
        if (live === undefined || live.state !== "attached") {
          deps.fence("the orphan index delete");
          await deps.kv.attach.delete(idx.key);
        } else return;
      }
      if ((await liveKvEntries(deps.kv.reserve, digestPrincipalFilter(digest))).length > 0) return;
      await deps.hold?.("reclaim-decided", digest);
      for (const p of await liveKvEntries(deps.kv.possess, digestPrincipalFilter(digest))) {
        deps.fence("the possession row delete");
        await deps.kv.possess.delete(p.key);
      }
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
