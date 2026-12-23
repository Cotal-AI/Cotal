/**
 * The sweep's direct-store passes. They run after the sweep's passes 1 and 2, on the lease
 * holder, under the serve fence and the in-process digest lock. Cross-holder exclusion is CAS at the
 * revision each pass observed: the sweeper reads by exact-key ordered scan (it holds no
 * `STREAM.MSG.GET`) and deletes only at an observed revision. Writes that may create a key (the
 * reconciler's) go through the data connection's index, which reads deletion markers.
 *
 * A refused value (`artifact-index-rows.ts`) keeps what the row it stands in for may have held: a refused
 * pointer keeps every copy of its digest, a refused upload its own copies, a refused attachment or
 * reservation its digest. No pass deletes one. A channel row holds its digest whether or not its index row
 * exists.
 *
 *  0. Finish every claimed removal, whatever else exists for the digest.
 *  1. Reconcile uploads: resume a stale `publishing` row, fail an `open` or `finalizing` row past its
 *     recovery window, clear what an ended upload left, delete a cleared row past the receipt window.
 *  2. Reclaim: a kept digest with no live attachment, no reservation at its epoch and no pending upload
 *     is claimed, then removed.
 *  3. Stale rows: possession and reservation rows of an epoch that is not the pointer's.
 *  4. Strays: stage objects and durable copies no live row and no pointer holds, and old proof objects.
 *     With no pointer at all, a digest that a channel row still holds keeps its copies. What an ended upload
 *     left is pass 1's until its row says that it is gone.
 *  5. Release charges whose rows ended.
 *
 * Every removal waits a bounded time for the store, and none keeps the others from their turn ({@link Removals}).
 * A digest that a request holds when its turn comes is left to a later sweep, because that request may wait for the
 * store for any time. So is one whose lapsed reservation the common passes had to leave.
 */
import type { ArtifactStoreGuard } from "@cotal-ai/core";
import { isStored, type IndexRows, type IndexSet } from "./artifact-index-rows.js";
import {
  attachmentKey, digestIndexFilter, digestOfToken, digestPrincipalFilter, DIRECT_PENDING_ALL, directPendingFilter, directPendingUpload, directPointerDigest, parsePendingKey,
  PRINCIPAL_ROW_FILTER,
  directPointerKey, directUploadId, directUploadKey, DIRECT_POINTER_FILTER, DIRECT_UPLOAD_FILTER, indexKeyPlace,
} from "./artifact-keys.js";
import { channelHolds, type AttachmentRow } from "./artifact-index.js";
import type { DirectCharges } from "./artifact-direct-charges.js";
import { deleteAt, writeAt, type DirectIndex, type PointerRow, type UploadRow } from "./artifact-direct-index.js";
import { clearUpload, currentGeneration, endedRow, inOtherStore, LATE_ARRIVAL_MS, publish, RECEIPT_WINDOW_MS, RECONCILE_AFTER_MS, RECOVERY_WINDOW_MS, removed, stageRemovable, type CopyStanding, type Removed } from "./artifact-direct.js";
import { ARTIFACT_LINK_MAX_TTL_SECONDS, ARTIFACT_STAGE_TTL_MS } from "@cotal-ai/core";
import type { DirectObjects } from "./artifact-direct-objects.js";
import type { DigestLocks } from "./artifact-verbs.js";

export interface DirectSweepDeps {
  objects: DirectObjects;
  /** Data-connection index: the reconciler's reads and writes. */
  index: DirectIndex;
  /** Sweeper-connection handles: scans and observed-revision deletes. */
  kv: IndexSet;
  charges: DirectCharges;
  locks: Pick<DigestLocks, "ifFree">;
  fence: (what: string) => void;
  now: number;
  log: (line: string) => void;
  /** Ordered test barriers, awaited at named points. Absent in a running daemon. */
  hold?: (point: "claimed" | "rows-scanned" | "before-object-delete", digest: string) => Promise<void>;
  /** A smaller {@link LAST_READ_MS}, for a test. Absent in a running daemon. */
  lastReadMs?: number;
  /** A smaller {@link STRAY_BATCH}, for a test. Absent in a running daemon. */
  strayBatch?: number;
  /** The reconciler's publication barriers. */
  publishHold?: (point: import("./artifact-direct.js").DirectHoldPoint) => Promise<void>;
}

export interface DirectSweepReport {
  removalsFinished: number;
  claimed: number;
  reconciled: number;
  expired: number;
  rowsDeleted: number;
  staleRows: number;
  strays: number;
  markersDeleted: number;
  proofs: number;
  chargesReleased: number;
}

/** How long the last read before a removal may take. The file opens for nobody meanwhile. */
const LAST_READ_MS = 60 * 1000;
/** The most stray stages, and the most stray copies, that one line of a sweep asks the store to remove. */
const STRAY_BATCH = 1000;
/** After how many late answers a line ends. */
const LATE_MAX = 2;

/** The removals of one kind in one sweep, in two lines: those no sweep has asked for yet, the oldest first, and those one
 *  has asked for in vain, the one asked for longest ago first. A line ends after {@link LATE_MAX} late answers, or after
 *  `most` requests, and does not end the other. A removal that fails goes to the end of the second line, so it keeps no
 *  other from its turn, and new ones do not keep back an old one that would go this time. */
class Removals<T> {
  private readonly waiting: ReadonlySet<string>;
  private readonly first = { asked: 0, late: 0 };
  private readonly repeated = { asked: 0, late: 0 };
  /** `items`, each line in its order. */
  readonly items: readonly T[];

  constructor(private readonly deps: Pick<DirectSweepDeps, "charges" | "fence">, private readonly kind: "kept" | "ended" | "stage" | "copy",
    oldestFirst: readonly T[], private readonly idOf: (item: T) => string, private readonly most = Infinity) {
    const { again } = deps.charges;
    const byName = new Map(oldestFirst.map((i) => [this.name(i), i]));
    for (const n of again) if (n.startsWith(`${kind}/`) && !byName.has(n)) again.delete(n);
    this.waiting = new Set(again);
    this.items = [...oldestFirst.filter((i) => !this.waiting.has(this.name(i))), ...[...again].flatMap((n) => byName.get(n) ?? [])];
  }

  private name(item: T): string { return `${this.kind}/${this.idOf(item)}`; }
  private line(item: T) { return this.waiting.has(this.name(item)) ? this.repeated : this.first; }

  /** Whether the line of `item` has ended, so that {@link ask} would not ask. */
  over(item: T): boolean { const l = this.line(item); return l.late >= LATE_MAX || l.asked >= this.most; }

  /** Run `remove` for `item` unless its line is {@link over}. Returns whether it is done. */
  async ask(item: T, remove: () => Promise<Removed>): Promise<boolean> {
    if (this.over(item)) return false;
    const line = this.line(item), { again } = this.deps.charges;
    line.asked++;
    const came = await remove();
    again.delete(this.name(item));
    if (came === "done") return true;
    again.add(this.name(item));
    if (came === "late") line.late++;
    // A lost lease refuses every removal: the sweep ends here.
    else this.deps.fence("the next removal");
    return false;
  }
}

/** What the sweeper finds on one exact key: a row with its revision, a refused value, or nothing. */
async function rowAt<T>(kv: IndexRows, key: string): Promise<{ value: T; revision: number } | "refused" | undefined> {
  const e = await kv.one(key);
  if (e?.operation === "REFUSED") return "refused";
  return e?.operation === "PUT" ? { value: e.json<T>(), revision: e.revision } : undefined;
}

/** A row by exact key on the sweeper, with its revision. */
async function liveRow<T>(kv: IndexRows, key: string): Promise<{ value: T; revision: number } | undefined> {
  const r = await rowAt<T>(kv, key);
  return r === "refused" ? undefined : r;
}

/** Every row under `filter`, with revisions. */
async function liveRows<T>(kv: IndexRows, filter: string): Promise<{ key: string; value: T; revision: number }[]> {
  return (await kv.live(filter)).map((e) => ({ key: e.key, value: e.json<T>(), revision: e.revision }));
}

/** Every pending marker under `filter`. Its key is all it says, so a refused one still marks. */
const markers = async (kv: IndexRows, filter: string) => (await kv.scan(filter)).filter(isStored);

const callerOf = (row: UploadRow) => ({ owner: row.owner, actor: row.actor, uid: row.uid });
const liveState = (s: string | undefined) => s === "open" || s === "finalizing" || s === "publishing";

/** One pass's dependencies, and the channel rows it found holding bytes. */
type Pass = DirectSweepDeps & { holds: Awaited<ReturnType<typeof channelHolds>> };

export async function directSweep(opts: DirectSweepDeps): Promise<DirectSweepReport> {
  const deps: Pass = { ...opts, holds: await channelHolds(opts.kv.attach) };
  const report: DirectSweepReport = { removalsFinished: 0, claimed: 0, reconciled: 0, expired: 0, rowsDeleted: 0, staleRows: 0, strays: 0, markersDeleted: 0, proofs: 0, chargesReleased: 0 };
  const guard: ArtifactStoreGuard = (w) => deps.fence(w);
  // Before any pass: the index must be this store's. A marker of another store stops the sweep, so
  // nothing of the other store's index is claimed, reclaimed or failed through this one.
  const marker = await deps.index.generation();
  if (marker.value === undefined && marker.otherStore !== undefined) {
    deps.log(`! artifacts: ${inOtherStore(marker.otherStore)}; the sweep did nothing`);
    return report;
  }
  // A marker that is gone, or that something else replaced, goes back first. Nothing is served until it is.
  const generation = await currentGeneration({ index: deps.index, objects: deps.objects }, guard, false);
  if (marker.value === undefined && generation !== undefined) deps.log(`! artifacts: the generation marker of the artifact index was missing or not written by this service; it is back, generation ${generation}`);

  // 0. Resolve claims a crash left half done, then finish claimed removals.
  const pointers = new Removals(deps, "kept", await liveRows<PointerRow>(deps.kv.possess, DIRECT_POINTER_FILTER), (p) => p.key);
  for (const p of pointers.items) {
    const digest = directPointerDigest(p.key);
    if (digest === undefined || (p.value.state !== "claiming" && p.value.state !== "deleting")) continue;
    await deps.locks.ifFree(digest, async () => {
      if (p.value.state === "claiming" && !(await resolveClaim(deps, digest))) return;
      if (await finishRemoval(deps, digest, (remove) => pointers.ask(p, remove))) report.removalsFinished++;
    });
  }

  // 1. Reconcile uploads.
  const uploads = new Removals(deps, "ended", await liveRows<UploadRow>(deps.kv.reserve, DIRECT_UPLOAD_FILTER), (u) => u.key);
  const clearing = { index: deps.index, charges: deps.charges, now: () => deps.now, objects: deps.objects as never };
  for (const u of uploads.items) {
    const id = directUploadId(u.key);
    if (id === undefined) continue;
    const row = u.value;
    const clear = () => deps.locks.ifFree(row.digest, () => uploads.ask(u, () => clearUpload(clearing, id, guard, (r) => copyStanding(deps, r.digest, id))));
    if (row.state === "publishing" && deps.now - (row.publishingSince ?? 0) >= RECONCILE_AFTER_MS) {
      if ((await deps.locks.ifFree(row.digest, () => publish({ ...clearing, clearsLater: true, hold: deps.publishHold }, callerOf(row), id, guard))) === undefined) continue;
      await clear();
      report.reconciled++;
    } else if ((row.state === "open" || row.state === "finalizing") && deps.now >= row.deadline + RECOVERY_WINDOW_MS) {
      const r = await deps.index.upload(id);
      if (r.value !== undefined && (r.value.state === "open" || r.value.state === "finalizing")
        && (await deps.index.writeUpload(id, r, { ...r.value, state: "failed", endedAt: deps.now, left: true }, guard, "expiring the upload")) !== undefined) {
        await deps.index.unmarkPending(row.digest, id, guard).catch(() => {});
        await clear();
        report.expired++;
      }
    } else if (endedRow(row) && row.left) {
      await clear();
    } else if (endedRow(row) && stageRemovable(row, deps.now) && deps.now - (row.endedAt ?? row.committedAt ?? row.deadline) >= RECEIPT_WINDOW_MS) {
      // Not while a request on its link can still land: only the row says how long the stage's key has to stay.
      if (await deleteAt(deps.kv.reserve, u.key, u.revision, deps.fence, "the receipt delete")) report.rowsDeleted++;
    }
  }

  // 2. Reclaim kept digests nothing holds.
  for (const p of pointers.items) {
    const digest = directPointerDigest(p.key);
    // Nothing is claimed that this sweep would not go on to remove: a claimed file takes no new upload.
    if (digest === undefined || p.value.state !== "kept" || pointers.over(p)) continue;
    await deps.locks.ifFree(digest, async () => {
      if (!(await claimIfUnheld(deps, digest))) return;
      report.claimed++;
      if (await finishRemoval(deps, digest, (remove) => pointers.ask(p, remove))) report.removalsFinished++;
    });
  }

  // 3. Stale-epoch rows, and pending markers whose upload ended (a best-effort unmark that failed).
  report.staleRows += await staleRows(deps);
  report.markersDeleted += await orphanMarkers(deps);

  // 4. Strays.
  report.proofs += await deps.objects.direct.sweepProofs(deps.now - RECOVERY_WINDOW_MS, guard).catch(() => 0);
  if (generation !== undefined) report.strays += await strays(deps, generation);

  // 5. Charges.
  // A pending charge whose row was never seen is held for a begin's whole life (the stage lifetime) plus
  // the recovery window before it is judged by its row.
  report.chargesReleased += await deps.charges.reconcile(async (id) => {
    const r = await rowAt<UploadRow>(deps.kv.reserve, directUploadKey(id));
    if (r === "refused") return "unknown";
    return r === undefined || (endedRow(r.value) && !r.value.left) ? undefined : endedRow(r.value) ? "left" : "open";
  }, deps.now, ARTIFACT_STAGE_TTL_MS + RECOVERY_WINDOW_MS);
  return report;
}

/** Whether one of `holds` keeps the object of `digest` at `epoch`. */
const holding = (holds: Pass["holds"], digest: string, epoch: string): boolean =>
  holds.get(digest)?.some((r) => r === "refused" || r.objectEpoch === epoch) === true;

/** Whether any channel or lifecycle holds a live attachment of the object kept for `digest` at `epoch`, as far as this
 *  pass's first read and the index rows say. */
async function attached(deps: Pass, digest: string, epoch: string): Promise<boolean> {
  if (holding(deps.holds, digest, epoch)) return true;
  for (const idx of (await deps.kv.attach.scan(digestIndexFilter(digest))).filter(isStored)) {
    let place: string;
    try { place = indexKeyPlace(digest, idx.key); } catch { continue; }
    const row = await rowAt<AttachmentRow>(deps.kv.attach, attachmentKey(place, digest));
    if (row === "refused" || (row?.value.state === "attached" && row.value.objectEpoch === epoch)) return true;
  }
  return false;
}

/** Whether a live attachment, a reservation at the pointer's epoch, or a pending upload holds `digest`.
 *  If none does, claim it: CAS the pointer `kept → deleting` at the revision read. */
async function claimIfUnheld(deps: Pass, digest: string): Promise<boolean> {
  const p = await liveRow<PointerRow>(deps.kv.possess, directPointerKey(digest));
  if (p === undefined || p.value.state !== "kept") return false;
  if (await attached(deps, digest, p.value.epoch)) return false;
  // A reservation holds only at the pointer's epoch, and only until its deadline (the sweep's pass 1
  // deletes a lapsed one and emits its audit event).
  for (const e of (await deps.kv.reserve.scan(digestPrincipalFilter(digest))).filter(isStored)) {
    if (e.operation === "REFUSED") return false;
    const r = e.json<{ pointerEpoch?: string; deadline?: number }>();
    if (r.pointerEpoch === p.value.epoch && (r.deadline ?? 0) > deps.now) return false;
  }
  for (const m of await markers(deps.kv.reserve, directPendingFilter(digest))) {
    const id = directPendingUpload(digest, m.key);
    if (id === undefined) continue;
    const u = await rowAt<UploadRow>(deps.kv.reserve, directUploadKey(id));
    if (u === "refused") return false;
    if (u !== undefined && liveState(u.value.state) && (u.value.state === "publishing" || deps.now < u.value.deadline + RECOVERY_WINDOW_MS)) return false;
  }
  if ((await writeAt<PointerRow>(deps.kv.possess, directPointerKey(digest), p, { ...p.value, state: "claiming", claimedAt: deps.now }, deps.fence, "the removal claim")) === undefined) return false;
  await deps.hold?.("claimed", digest);
  return resolveClaim(deps, digest);
}

/** What `read` gives, or a failure after `ms`. The read itself is not stopped. */
async function within<T>(ms: number, read: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([read(), new Promise<never>((_, fail) => { timer = setTimeout(() => fail(new Error("artifacts: reading who holds a file took too long")), ms); })]);
  } finally { clearTimeout(timer); }
}

/** Resolve a `claiming` pointer, here or after a crash. A confirm on any daemon reads the pointer again
 *  after its insert and rolls back unless it is still `kept`, so once the pointer is `claiming` no new
 *  attachment can stay. An attachment that landed before that is seen here: the pointer goes back to
 *  `kept` and nothing is removed. Otherwise it becomes `deleting`, and only then may anything be removed.
 *  Their index rows are read first, which finds an attachment at once. Without one, the attachments
 *  themselves are read, all of them: the last word does not depend on an index row. When that fails or takes
 *  too long, the pointer goes back too, since the file opens for nobody while it is claimed.
 *  Returns whether the pointer is now `deleting`. */
async function resolveClaim(deps: Pass, digest: string): Promise<boolean> {
  const key = directPointerKey(digest);
  const claim = await liveRow<PointerRow>(deps.kv.possess, key);
  if (claim === undefined || claim.value.state !== "claiming") return claim?.value.state === "deleting";
  let back = true, unread: { why: unknown } | undefined;
  try {
    back = await within(deps.lastReadMs ?? LAST_READ_MS, async () =>
      await attached(deps, digest, claim.value.epoch) || holding(await channelHolds(deps.kv.attach), digest, claim.value.epoch));
  }
  catch (why) { unread = { why }; }
  const { claimedAt: _c, ...kept } = claim.value;
  const next: PointerRow = back ? { ...kept, state: "kept" } : { ...claim.value, state: "deleting" };
  if ((await writeAt(deps.kv.possess, key, claim, next, deps.fence, back ? "returning the removal claim" : "confirming the removal claim")) === undefined) back = true;
  if (unread !== undefined) throw unread.why;
  return !back;
}

/** Removal steps 2 to 5 under a `deleting` claim. Returns true once the pointer is gone. */
async function finishRemoval(deps: DirectSweepDeps, digest: string, ask: (remove: () => Promise<Removed>) => Promise<boolean>): Promise<boolean> {
  const key = directPointerKey(digest);
  const claim = await liveRow<PointerRow>(deps.kv.possess, key);
  if (claim === undefined || claim.value.state !== "deleting") return false;
  const epoch = claim.value.epoch;
  // Step 2: a publisher at this epoch, or one not yet stamped, aborts and removes its own rows first.
  // One whose row is refused cannot finish.
  for (const m of await markers(deps.kv.reserve, directPendingFilter(digest))) {
    const id = directPendingUpload(digest, m.key);
    if (id === undefined) continue;
    const u = await liveRow<UploadRow>(deps.kv.reserve, directUploadKey(id));
    if (u?.value.state === "publishing" && (u.value.pointerEpoch === epoch || u.value.pointerEpoch === undefined)) return false;
  }
  // Step 3: rows of this epoch (or of none), deleted only while this exact claim holds.
  const ofEpoch = async (kv: IndexRows) => (await kv.live(digestPrincipalFilter(digest)))
    .filter((e) => [epoch, undefined].includes(e.json<{ pointerEpoch?: string }>().pointerEpoch)).map((e) => ({ kv, key: e.key, revision: e.revision }));
  for (let attempt = 0; attempt < 8; attempt++) {
    const rows = [...await ofEpoch(deps.kv.possess), ...await ofEpoch(deps.kv.reserve)];
    await deps.hold?.("rows-scanned", digest);
    const now = await liveRow<PointerRow>(deps.kv.possess, key);
    if (now === undefined || now.revision !== claim.revision) return false;
    let lost = false;
    for (const r of rows) if (!(await deleteAt(r.kv, r.key, r.revision, deps.fence, "a row of the removed epoch"))) lost = true;
    if (!lost) break;
    if (attempt === 7) return false;
  }
  // Step 4: the exact object this pointer named.
  await deps.hold?.("before-object-delete", digest);
  const { generation, uploadId } = claim.value;
  if (!(await ask(() => removed(() => deps.objects.direct.at(generation).removeDurable(digest, uploadId, (w) => deps.fence(w)),
    (e) => deps.log(`! artifacts: the store refused to remove a file that nothing holds (${e.message}); a later sweep asks again`))))) return false;
  // Step 5: the pointer, at the claim's revision.
  return deleteAt(deps.kv.possess, key, claim.revision, deps.fence, "the kept pointer delete");
}

/** Pass 3, in this read order: rows, then pointer, then pending markers, then the
 *  pointer again before each delete. A refused pointer keeps every row. */
async function staleRows(deps: DirectSweepDeps): Promise<number> {
  const byDigest = new Map<string, { kv: IndexRows; key: string; epoch: string; revision: number }[]>();
  for (const kv of [deps.kv.possess, deps.kv.reserve]) {
    for (const e of await kv.live(PRINCIPAL_ROW_FILTER)) {
      const token = e.key.split(".")[0]!;
      let digest: string;
      try { digest = digestOfToken(token); } catch { continue; }
      const epoch = e.json<{ pointerEpoch?: string }>().pointerEpoch;
      if (epoch === undefined) continue;
      const list = byDigest.get(digest) ?? [];
      list.push({ kv, key: e.key, epoch, revision: e.revision });
      byDigest.set(digest, list);
    }
  }
  let n = 0;
  for (const [digest, rows] of byDigest) {
    n += (await deps.locks.ifFree(digest, async () => {
      const p = await rowAt<PointerRow>(deps.kv.possess, directPointerKey(digest));
      if (p === "refused") return 0;
      const held = new Set<string>();
      for (const m of await markers(deps.kv.reserve, directPendingFilter(digest))) {
        const id = directPendingUpload(digest, m.key);
        const u = id === undefined ? undefined : await liveRow<UploadRow>(deps.kv.reserve, directUploadKey(id));
        if (u?.value.state === "publishing" && u.value.pointerEpoch !== undefined) held.add(u.value.pointerEpoch);
      }
      let deleted = 0;
      for (const r of rows) {
        if (r.epoch === p?.value.epoch || held.has(r.epoch)) continue;
        const again = await rowAt<PointerRow>(deps.kv.possess, directPointerKey(digest));
        if (again === "refused" || (again?.revision ?? 0) !== (p?.revision ?? 0)) break;
        if (await deleteAt(r.kv, r.key, r.revision, deps.fence, "a stale-epoch row")) deleted++;
      }
      return deleted;
    })) ?? 0;
  }
  return n;
}

/** Pending markers whose upload row is terminal or gone, deleted at their observed revision. A marker
 *  of a live or refused row is never touched: it protects that upload's digest. */
async function orphanMarkers(deps: DirectSweepDeps): Promise<number> {
  let n = 0;
  for (const m of await markers(deps.kv.reserve, DIRECT_PENDING_ALL)) {
    const parsed = parsePendingKey(m.key);
    if (parsed === undefined || m.operation !== "PUT") continue;
    const u = await rowAt<UploadRow>(deps.kv.reserve, directUploadKey(parsed.uploadId));
    if (u === "refused" || (u !== undefined && liveState(u.value.state))) continue;
    if (await deps.locks.ifFree(parsed.digest, () => deleteAt(deps.kv.reserve, m.key, m.revision, deps.fence, "an ended upload's pending marker"))) n++;
  }
  return n;
}

/** What the copy of `digest` that upload `id` made is. With no pointer, a channel row may name it, and so may a
 *  refused value in a reservation's place. */
async function copyStanding(deps: Pass, digest: string, id: string): Promise<CopyStanding> {
  const p = await rowAt<PointerRow>(deps.kv.possess, directPointerKey(digest));
  if (p === "refused") return "unknown";
  if (p !== undefined) return p.value.uploadId === id ? "kept" : "stray";
  const named = deps.holds.has(digest) || (await deps.kv.reserve.scan(digestPrincipalFilter(digest))).some((e) => e.operation === "REFUSED");
  return named ? "unknown" : "stray";
}

/** Pass 4: stage objects and durable copies with no live claim. */
async function strays(deps: Pass, generation: string): Promise<number> {
  const at = deps.objects.direct.at(generation);
  const { staged, durable } = await at.inventory();
  const byAge = (a: { lastModifiedMs: number }, b: { lastModifiedMs: number }) => a.lastModifiedMs - b.lastModifiedMs;
  const most = deps.strayBatch ?? STRAY_BATCH;
  const stages = new Removals(deps, "stage", [...staged].sort(byAge), (s) => s.key, most);
  const copies = new Removals(deps, "copy", [...durable].sort(byAge), (d) => d.key.uploadId, most);
  let n = 0;
  const rowOf = async (id: string) => {
    const r = await rowAt<UploadRow>(deps.kv.reserve, directUploadKey(id));
    return r === "refused" ? r : r?.value;
  };
  for (const s of stages.items) {
    if (stages.over(s)) continue;
    const row = await rowOf(s.key);
    if (row === "refused" || row?.left) continue;
    const ended = row === undefined || row.state === "committed" || row.state === "failed";
    if (!ended) continue;
    // A stage whose link can still start a request stays, or the same link could store it again. With
    // no row, the store's own time says how old it is.
    if (row !== undefined ? !stageRemovable(row, deps.now) : deps.now - s.lastModifiedMs < (ARTIFACT_LINK_MAX_TTL_SECONDS * 1000 + LATE_ARRIVAL_MS)) continue;
    if (await stages.ask(s, () => removed(() => at.removeStaged(s.key, (w) => deps.fence(w))))) n++;
  }
  for (const d of copies.items) {
    if (copies.over(d)) continue;
    await deps.locks.ifFree(d.key.digest, async () => {
      const row = await rowOf(d.key.uploadId);
      if (row === "refused" || row?.left) return;
      const ended = row === undefined || row.state === "committed" || row.state === "failed";
      if (!ended) return;
      if ((await copyStanding(deps, d.key.digest, d.key.uploadId)) !== "stray") return;
      if (await copies.ask(d, () => removed(() => at.removeDurable(d.key.digest, d.key.uploadId, (w) => deps.fence(w))))) n++;
    });
  }
  return n;
}
