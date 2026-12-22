/**
 * The sweep's direct-store passes. They run after the sweep's passes 1 and 2, on the lease
 * holder, under the serve fence and the in-process digest lock. Cross-holder exclusion is CAS at the
 * revision each pass observed: the sweeper reads by exact-key ordered scan (it holds no
 * `STREAM.MSG.GET`) and deletes only at an observed revision. Writes that may create a key (the
 * reconciler's) go through the data connection's index, which reads deletion markers.
 *
 *  0. Finish every claimed removal, whatever else exists for the digest.
 *  1. Reconcile uploads: resume a stale `publishing` row, fail an `open` or `finalizing` row past its
 *     recovery window, delete a terminal row past the receipt window. An upload in parts follows its own
 *     rules (`artifact-direct-parts.ts`): an `open` one past its deadline or end is ended and aborted at
 *     the store, and a `finalizing` one is resumed once its hold is released or lapsed, never aborted.
 *  2. Reclaim: a kept digest with no live attachment, no reservation at its epoch and no pending upload
 *     is claimed, then removed.
 *  3. Stale rows: possession and reservation rows of an epoch that is not the pointer's, and part list
 *     rows of a commit attempt that no upload row and no pointer names.
 *  4. Strays: stage objects, durable copies and objects stored in parts that no live row and no pointer
 *     holds, and old proof objects.
 *  5. Release charges whose rows ended.
 */
import type { KV, KvEntry } from "@nats-io/kv";
import { isCasLoss, scanKvEntries, type ArtifactStoreGuard } from "@cotal-ai/core";
import {
  attachmentKey, digestIndexFilter, digestOfToken, digestPrincipalFilter, DIRECT_PART_LIST_ALL, DIRECT_PENDING_ALL, directPendingFilter, directPendingUpload, directPointerDigest,
  parsePartListKey, parsePendingKey,
  PRINCIPAL_ROW_FILTER,
  directPointerKey, directUploadId, directUploadKey, DIRECT_POINTER_FILTER, DIRECT_UPLOAD_FILTER, indexKeyChannel,
} from "./artifact-keys.js";
import type { AttachmentRow } from "./artifact-index.js";
import type { DirectCharges } from "./artifact-direct-charges.js";
import type { DirectIndex, PointerRow, UploadRow } from "./artifact-direct-index.js";
import { currentGeneration, LATE_ARRIVAL_MS, publish, RECEIPT_WINDOW_MS, RECONCILE_AFTER_MS, RECOVERY_WINDOW_MS, stageRemovable } from "./artifact-direct.js";
import { ARTIFACT_LINK_MAX_TTL_SECONDS, ARTIFACT_STAGE_TTL_MS } from "@cotal-ai/core";
import type { DirectObjects } from "./artifact-direct-objects.js";
import type { DigestLocks } from "./artifact-verbs.js";
import { removePartsObject, sweepPartsRow } from "./artifact-direct-parts.js";

export interface DirectSweepDeps {
  objects: DirectObjects;
  /** Data-connection index: the reconciler's reads and writes. */
  index: DirectIndex;
  /** Sweeper-connection handles: scans and observed-revision deletes. */
  kv: { attach: KV; possess: KV; reserve: KV };
  charges: DirectCharges;
  locks: DigestLocks;
  fence: (what: string) => void;
  now: number;
  log: (line: string) => void;
  /** Ordered test barriers, awaited at named points. Absent in a running daemon. */
  hold?: (point: "claimed" | "rows-scanned" | "before-object-delete", digest: string) => Promise<void>;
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

const STRAY_BATCH = 1000;

/** The latest message on exactly `key`, deletion markers included. */
async function lastOf(kv: KV, key: string): Promise<KvEntry | undefined> {
  const { entries } = await scanKvEntries(kv, key);
  const hits = entries.filter((e) => e.key === key);
  return hits[hits.length - 1];
}

/** A live JSON row by exact key on the sweeper, with its revision. */
async function liveRow<T>(kv: KV, key: string): Promise<{ value: T; revision: number } | undefined> {
  const e = await lastOf(kv, key);
  if (e === undefined || e.operation !== "PUT") return undefined;
  try { return { value: e.json<T>(), revision: e.revision }; } catch { return undefined; }
}

/** Every live row under `filter`, with revisions. */
async function liveRows<T>(kv: KV, filter: string): Promise<{ key: string; value: T; revision: number }[]> {
  const { entries } = await scanKvEntries(kv, filter);
  const last = new Map<string, KvEntry>();
  for (const e of entries) last.set(e.key, e);
  const out: { key: string; value: T; revision: number }[] = [];
  for (const e of last.values()) {
    if (e.operation !== "PUT") continue;
    try { out.push({ key: e.key, value: e.json<T>(), revision: e.revision }); } catch { /* not a row of this shape */ }
  }
  return out;
}

const enc = new TextEncoder();

async function deleteAt(kv: KV, key: string, revision: number, fence: (w: string) => void, what: string): Promise<boolean> {
  fence(what);
  try { await kv.delete(key, { previousSeq: revision }); return true; }
  catch (e) { if (isCasLoss(e)) return false; throw e; }
}

const callerOf = (row: UploadRow) => ({ owner: row.owner, actor: row.actor, uid: row.uid });
const liveState = (s: string | undefined) => s === "open" || s === "finalizing" || s === "publishing";

export async function directSweep(deps: DirectSweepDeps): Promise<DirectSweepReport> {
  const report: DirectSweepReport = { removalsFinished: 0, claimed: 0, reconciled: 0, expired: 0, rowsDeleted: 0, staleRows: 0, strays: 0, markersDeleted: 0, proofs: 0, chargesReleased: 0 };
  const guard: ArtifactStoreGuard = (w) => deps.fence(w);
  // Before any pass: the index must be this store's. A marker naming another store stops the sweep, so
  // nothing of the other store's index is claimed, reclaimed or failed through this one.
  const marker = await deps.index.generation();
  if (marker.value !== undefined && marker.value.configId !== deps.objects.direct.configId) {
    deps.log("! artifacts: the space's artifacts are in another store; the sweep did nothing");
    return report;
  }

  // 0. Resolve claims a crash left half done, then finish claimed removals.
  const pointers = await liveRows<PointerRow>(deps.kv.possess, DIRECT_POINTER_FILTER);
  for (const p of pointers) {
    const digest = directPointerDigest(p.key);
    if (digest === undefined) continue;
    if (p.value.state === "claiming" && !(await deps.locks.run(digest, () => resolveClaim(deps, digest)))) continue;
    if (p.value.state === "claiming" || p.value.state === "deleting")
      if (await deps.locks.run(digest, () => finishRemoval(deps, digest))) report.removalsFinished++;
  }

  // 1. Reconcile uploads.
  const uploads = await liveRows<UploadRow>(deps.kv.reserve, DIRECT_UPLOAD_FILTER);
  for (const u of uploads) {
    const id = directUploadId(u.key);
    if (id === undefined) continue;
    const row = u.value;
    if (row.parts !== undefined && ((row.state !== "committed" && row.state !== "failed") || row.parts.abortPending === true)) {
      const parts = { index: deps.index, charges: deps.charges, now: () => deps.now, objects: deps.objects as never, hold: deps.publishHold };
      const done = await sweepPartsRow(parts, id, guard, (d, work) => deps.locks.run(d, work), deps.log);
      if (done === "resumed") report.reconciled++;
      else if (done === "ended") report.expired++;
      continue;
    }
    if (row.state === "publishing" && deps.now - (row.publishingSince ?? 0) >= RECONCILE_AFTER_MS) {
      await deps.locks.run(row.digest, () => publish({ index: deps.index, charges: deps.charges, now: () => deps.now, objects: deps.objects as never, hold: deps.publishHold }, callerOf(row), id, guard));
      report.reconciled++;
    } else if ((row.state === "open" || row.state === "finalizing") && deps.now >= row.deadline + RECOVERY_WINDOW_MS) {
      const r = await deps.index.upload(id);
      if (r.value !== undefined && (r.value.state === "open" || r.value.state === "finalizing")
        && (await deps.index.writeUpload(id, r, { ...r.value, state: "failed", endedAt: deps.now }, guard, "expiring the upload")) !== undefined) {
        deps.charges.release(id);
        await deps.index.unmarkPending(row.digest, id, guard).catch(() => {});
        report.expired++;
      }
    } else if ((row.state === "committed" || row.state === "failed") && deps.now - (row.endedAt ?? row.committedAt ?? row.deadline) >= RECEIPT_WINDOW_MS) {
      if (await deleteAt(deps.kv.reserve, u.key, u.revision, deps.fence, "the receipt delete")) report.rowsDeleted++;
    }
  }

  // 2. Reclaim kept digests nothing holds.
  for (const p of pointers) {
    const digest = directPointerDigest(p.key);
    if (digest === undefined || p.value.state !== "kept") continue;
    const claimed = await deps.locks.run(digest, () => claimIfUnheld(deps, digest));
    if (claimed) {
      report.claimed++;
      if (await deps.locks.run(digest, () => finishRemoval(deps, digest))) report.removalsFinished++;
    }
  }

  // 3. Stale-epoch rows, and pending markers whose upload ended (a best-effort unmark that failed).
  report.staleRows += await staleRows(deps);
  report.staleRows += await orphanPartLists(deps);
  report.markersDeleted += await orphanMarkers(deps);

  // 4. Strays.
  const generation = await currentGeneration({ index: deps.index, objects: deps.objects }, guard, false).catch(() => undefined);
  report.proofs += await deps.objects.direct.sweepProofs(deps.now - RECOVERY_WINDOW_MS, guard).catch(() => 0);
  if (generation !== undefined) report.strays += await strays(deps, generation);

  // 5. Charges.
  // A pending charge whose row was never seen is held for a begin's whole life (the stage lifetime) plus
  // the recovery window before it is judged by its row.
  report.chargesReleased += await deps.charges.reconcile(async (id) => (await liveRow<UploadRow>(deps.kv.reserve, directUploadKey(id)))?.value.state, deps.now, ARTIFACT_STAGE_TTL_MS + RECOVERY_WINDOW_MS);
  return report;
}

/** Whether any channel holds a live attachment of `digest`. */
async function attached(deps: DirectSweepDeps, digest: string): Promise<boolean> {
  for (const idx of await liveRows<unknown>(deps.kv.attach, digestIndexFilter(digest))) {
    let channel: string;
    try { channel = indexKeyChannel(digest, idx.key); } catch { continue; }
    const row = await liveRow<AttachmentRow>(deps.kv.attach, attachmentKey(channel, digest));
    if (row?.value.state === "attached") return true;
  }
  return false;
}

/** Whether a live attachment, a reservation at the pointer's epoch, or a pending upload holds `digest`.
 *  If none does, claim it: CAS the pointer `kept → deleting` at the revision read. */
async function claimIfUnheld(deps: DirectSweepDeps, digest: string): Promise<boolean> {
  const p = await liveRow<PointerRow>(deps.kv.possess, directPointerKey(digest));
  if (p === undefined || p.value.state !== "kept") return false;
  if (await attached(deps, digest)) return false;
  // A reservation holds only at the pointer's epoch, and only until its deadline (pass 2 deletes
  // a lapsed one and emits its audit event).
  for (const r of await liveRows<{ pointerEpoch?: string; deadline?: number }>(deps.kv.reserve, digestPrincipalFilter(digest)))
    if (r.value.pointerEpoch === p.value.epoch && (r.value.deadline ?? 0) > deps.now) return false;
  for (const m of await liveRows<unknown>(deps.kv.reserve, directPendingFilter(digest))) {
    const id = directPendingUpload(digest, m.key);
    if (id === undefined) continue;
    const u = await liveRow<UploadRow>(deps.kv.reserve, directUploadKey(id));
    if (u !== undefined && liveState(u.value.state) && (u.value.state === "publishing" || deps.now < u.value.deadline + RECOVERY_WINDOW_MS)) return false;
  }
  deps.fence("the removal claim");
  try {
    await deps.kv.possess.put(directPointerKey(digest), enc.encode(JSON.stringify({ ...p.value, state: "claiming", claimedAt: deps.now })), { previousSeq: p.revision });
  } catch (e) {
    if (isCasLoss(e)) return false;
    throw e;
  }
  await deps.hold?.("claimed", digest);
  return resolveClaim(deps, digest);
}

/** Resolve a `claiming` pointer, here or after a crash. A confirm on any daemon reads the pointer again
 *  after its insert and rolls back unless it is still `kept`, so once the pointer is `claiming` no new
 *  attachment can stay. An attachment that landed before that is seen here: the pointer goes back to
 *  `kept` and nothing is removed. Otherwise it becomes `deleting`, and only then may anything be removed.
 *  Returns whether the pointer is now `deleting`. */
async function resolveClaim(deps: DirectSweepDeps, digest: string): Promise<boolean> {
  const key = directPointerKey(digest);
  const claim = await liveRow<PointerRow>(deps.kv.possess, key);
  if (claim === undefined || claim.value.state !== "claiming") return claim?.value.state === "deleting";
  const back = await attached(deps, digest);
  deps.fence(back ? "returning the removal claim" : "confirming the removal claim");
  const { claimedAt: _c, ...kept } = claim.value;
  try {
    await deps.kv.possess.put(key, enc.encode(JSON.stringify(back ? { ...kept, state: "kept" } : { ...claim.value, state: "deleting" })), { previousSeq: claim.revision });
  } catch (e) {
    if (isCasLoss(e)) return false;
    throw e;
  }
  return !back;
}

/** Removal steps 2 to 5 under a `deleting` claim. Returns true once the pointer is gone. */
async function finishRemoval(deps: DirectSweepDeps, digest: string): Promise<boolean> {
  const key = directPointerKey(digest);
  const claim = await liveRow<PointerRow>(deps.kv.possess, key);
  if (claim === undefined || claim.value.state !== "deleting") return false;
  const epoch = claim.value.epoch;
  // Step 2: a publisher at this epoch, or one not yet stamped, aborts and removes its own rows first.
  for (const m of await liveRows<unknown>(deps.kv.reserve, directPendingFilter(digest))) {
    const id = directPendingUpload(digest, m.key);
    if (id === undefined) continue;
    const u = await liveRow<UploadRow>(deps.kv.reserve, directUploadKey(id));
    if (u?.value.state === "publishing" && (u.value.pointerEpoch === epoch || u.value.pointerEpoch === undefined)) return false;
  }
  // Step 3: rows of this epoch (or of none), deleted only while this exact claim holds.
  for (let attempt = 0; attempt < 8; attempt++) {
    const rows = [
      ...(await liveRows<{ pointerEpoch?: string }>(deps.kv.possess, digestPrincipalFilter(digest))).map((r) => ({ kv: deps.kv.possess, ...r })),
      ...(await liveRows<{ pointerEpoch?: string }>(deps.kv.reserve, digestPrincipalFilter(digest))).map((r) => ({ kv: deps.kv.reserve, ...r })),
    ].filter((r) => r.value.pointerEpoch === epoch || r.value.pointerEpoch === undefined);
    await deps.hold?.("rows-scanned", digest);
    const now = await liveRow<PointerRow>(deps.kv.possess, key);
    if (now === undefined || now.revision !== claim.revision) return false;
    let lost = false;
    for (const r of rows) if (!(await deleteAt(r.kv, r.key, r.revision, deps.fence, "a row of the removed epoch"))) lost = true;
    if (!lost) break;
    if (attempt === 7) return false;
  }
  // Step 4: the exact object this pointer named, and the part list of an object stored in parts with it.
  await deps.hold?.("before-object-delete", digest);
  if (claim.value.parts !== undefined)
    await removePartsObject({ objects: deps.objects as never, index: deps.index }, claim.value.generation, claim.value.uploadId, claim.value.parts, (w) => deps.fence(w));
  else await deps.objects.direct.at(claim.value.generation).removeDurable(digest, claim.value.uploadId, (w) => deps.fence(w));
  // Step 5: the pointer, at the claim's revision.
  return deleteAt(deps.kv.possess, key, claim.revision, deps.fence, "the kept pointer delete");
}

/** Pass 3, in this read order: rows, then pointer, then pending markers, then the
 *  pointer again before each delete. */
async function staleRows(deps: DirectSweepDeps): Promise<number> {
  const byDigest = new Map<string, { kv: KV; key: string; value: { pointerEpoch?: string }; revision: number }[]>();
  for (const kv of [deps.kv.possess, deps.kv.reserve]) {
    for (const r of await liveRows<{ pointerEpoch?: string }>(kv, PRINCIPAL_ROW_FILTER)) {
      const token = r.key.split(".")[0]!;
      let digest: string;
      try { digest = digestOfToken(token); } catch { continue; }
      if (r.value.pointerEpoch === undefined) continue;
      const list = byDigest.get(digest) ?? [];
      list.push({ kv, ...r });
      byDigest.set(digest, list);
    }
  }
  let n = 0;
  for (const [digest, rows] of byDigest) {
    n += await deps.locks.run(digest, async () => {
      const p = await liveRow<PointerRow>(deps.kv.possess, directPointerKey(digest));
      const held = new Set<string>();
      for (const m of await liveRows<unknown>(deps.kv.reserve, directPendingFilter(digest))) {
        const id = directPendingUpload(digest, m.key);
        const u = id === undefined ? undefined : await liveRow<UploadRow>(deps.kv.reserve, directUploadKey(id));
        if (u?.value.state === "publishing" && u.value.pointerEpoch !== undefined) held.add(u.value.pointerEpoch);
      }
      let deleted = 0;
      for (const r of rows) {
        if (r.value.pointerEpoch === p?.value.epoch || held.has(r.value.pointerEpoch!)) continue;
        const again = await liveRow<PointerRow>(deps.kv.possess, directPointerKey(digest));
        if ((again?.revision ?? 0) !== (p?.revision ?? 0)) break;
        if (await deleteAt(r.kv, r.key, r.revision, deps.fence, "a stale-epoch row")) deleted++;
      }
      return deleted;
    });
  }
  return n;
}

/** Pending markers whose upload row is terminal or gone, deleted at their observed revision. A marker
 *  of a live row is never touched: it protects that upload's digest. */
async function orphanMarkers(deps: DirectSweepDeps): Promise<number> {
  let n = 0;
  for (const m of await liveRows<unknown>(deps.kv.reserve, DIRECT_PENDING_ALL)) {
    const parsed = parsePendingKey(m.key);
    if (parsed === undefined) continue;
    const u = await liveRow<UploadRow>(deps.kv.reserve, directUploadKey(parsed.uploadId));
    if (u !== undefined && liveState(u.value.state)) continue;
    if (await deps.locks.run(parsed.digest, () => deleteAt(deps.kv.reserve, m.key, m.revision, deps.fence, "an ended upload's pending marker"))) n++;
  }
  return n;
}

/** The upload ids and commit attempts that pointers to objects stored in parts name. Read after the
 *  upload rows a pass judged, since a pointer is written before its row commits. */
async function partsPointers(deps: DirectSweepDeps): Promise<Map<string, string>> {
  const named = new Map<string, string>();
  for (const p of await liveRows<PointerRow>(deps.kv.possess, DIRECT_POINTER_FILTER))
    if (p.value.parts !== undefined) named.set(p.value.uploadId, p.value.parts.attempt);
  return named;
}

/** Part list rows of an attempt that neither its upload row nor a pointer names, deleted at their observed
 *  revision. A commit records its attempt in the row before it writes any of the attempt's rows, and a
 *  pointer names the attempt before the row commits, so a row named by neither describes no object. */
async function orphanPartLists(deps: DirectSweepDeps): Promise<number> {
  const rows = await liveRows<unknown>(deps.kv.possess, DIRECT_PART_LIST_ALL);
  if (rows.length === 0) return 0;
  const kept = new Map<string, boolean>();
  const judged: { key: string; revision: number; uploadId: string; attempt: string }[] = [];
  for (const r of rows) {
    const k = parsePartListKey(r.key);
    if (k !== undefined) judged.push({ key: r.key, revision: r.revision, uploadId: k.uploadId, attempt: k.attempt });
  }
  for (const j of judged) {
    const id = `${j.uploadId}_${j.attempt}`;
    if (kept.has(id)) continue;
    const u = (await liveRow<UploadRow>(deps.kv.reserve, directUploadKey(j.uploadId)))?.value;
    kept.set(id, u?.parts?.attempt === j.attempt && (u.state === "finalizing" || u.state === "publishing" || u.state === "committed"));
  }
  const named = await partsPointers(deps);
  let n = 0;
  for (const j of judged) {
    if (kept.get(`${j.uploadId}_${j.attempt}`) === true || named.get(j.uploadId) === j.attempt) continue;
    if (await deleteAt(deps.kv.possess, j.key, j.revision, deps.fence, "a part list row no commit names")) n++;
  }
  return n;
}

/** Pass 4: stage objects and durable copies with no live claim, at most {@link STRAY_BATCH} a pass. */
async function strays(deps: DirectSweepDeps, generation: string): Promise<number> {
  const at = deps.objects.direct.at(generation);
  const { staged, durable } = await at.inventory();
  let n = 0;
  const rowOf = async (id: string) => (await liveRow<UploadRow>(deps.kv.reserve, directUploadKey(id)))?.value;
  for (const s of staged) {
    if (n >= STRAY_BATCH) break;
    const row = await rowOf(s.key);
    const ended = row === undefined || row.state === "committed" || row.state === "failed";
    if (!ended) continue;
    // A stage whose link can still start a request stays, or the same link could store it again. With
    // no row, the store's own time says how old it is.
    if (row !== undefined ? !stageRemovable(row, deps.now) : deps.now - s.lastModifiedMs < (ARTIFACT_LINK_MAX_TTL_SECONDS * 1000 + LATE_ARRIVAL_MS)) continue;
    await at.removeStaged(s.key, (w) => deps.fence(w)).catch(() => {});
    n++;
  }
  for (const d of durable) {
    if (n >= STRAY_BATCH) break;
    await deps.locks.run(d.key.digest, async () => {
      const row = await rowOf(d.key.uploadId);
      const ended = row === undefined || row.state === "committed" || row.state === "failed";
      if (!ended) return;
      const p = await liveRow<PointerRow>(deps.kv.possess, directPointerKey(d.key.digest));
      if (p?.value.uploadId === d.key.uploadId) return;
      await at.removeDurable(d.key.digest, d.key.uploadId, (w) => deps.fence(w)).catch(() => {});
      n++;
    });
  }
  // Objects stored in parts: one whose upload ended, or whose row is gone, and that no pointer names. A
  // completion lands only while its row is live, and a pointer is written before its row commits.
  if (at.parts !== undefined && n < STRAY_BATCH) {
    const ended: string[] = [];
    for (const o of await at.parts.inventory()) {
      if (directUploadId(`=u.${o.key}`) === undefined) continue;
      const row = await rowOf(o.key);
      if (row === undefined || row.state === "committed" || row.state === "failed") ended.push(o.key);
    }
    const named = ended.length > 0 ? await partsPointers(deps) : new Map<string, string>();
    for (const id of ended) {
      if (n >= STRAY_BATCH) break;
      if (named.has(id)) continue;
      await at.parts.remove(id, (w) => deps.fence(w)).catch(() => {});
      n++;
    }
  }
  return n;
}
