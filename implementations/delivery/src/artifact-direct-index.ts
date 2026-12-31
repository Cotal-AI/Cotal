/**
 * The direct path's index rows (SPEC 13.23, revision 3). Four key families
 * live in the existing index buckets beside the existing rows, and every key comes from `artifact-keys.ts`:
 *
 *  - upload row, reservation bucket, `=u.<uploadId>`: one direct upload from `put-begin` to its end;
 *  - pending marker, reservation bucket, `=p.<digestToken>.<uploadId>`: a commit that verified its
 *    stage, so the sweep keeps the digest until that upload settles;
 *  - kept pointer, possession bucket, `=k.<digestToken>`: the one durable object a digest is read from,
 *    and its epoch;
 *  - generation, possession bucket, `=g.current`: the storage generation every key of the space is under.
 *
 * Writes follow one rule, because keys are deleted and written again: the expected revision is the one
 * just read with deletion markers visible. A key that never held a message is written at 0, a key
 * whose latest message is a delete or purge marker at that marker's revision, and a live key at its
 * revision. Reads that decide a write are leader-served `kv.get` on `artifact-data`. Every write runs
 * its guard immediately before the publish.
 */
import { isCasLoss } from "@cotal-ai/core";
import type { IndexRows } from "./artifact-index-rows.js";
import {
  directGenerationKey, directPointerKey, directPendingKey, directUploadKey, principalDigestKey,
} from "./artifact-keys.js";
import type { Caller, WriteGuard } from "./artifact-index.js";

/** Where a direct upload stands. `publishing` is a durable intent that only a publisher settles. */
export type UploadState = "open" | "finalizing" | "publishing" | "committed" | "failed";

export interface UploadRow {
  state: UploadState;
  digest: string;
  owner: string;
  actor: string;
  uid: string;
  size: number;
  name: string;
  mediaType: string;
  /** Epoch ms after which the upload link starts no request. */
  linkExpiresAt: number;
  /** Epoch ms one hour after begin. Never extended. */
  deadline: number;
  configId: string;
  generation: string;
  /** Set by `open → finalizing`: what the stage HEAD showed, and this publication's reservation id. */
  verified?: { etag: string; size: number; reservationId: string };
  publishingSince?: number;
  /** Stamped together at publication step 3, once. */
  pointerEpoch?: string;
  publishedSeq?: number;
  receipt?: { digest: string; size: number };
  committedAt?: number;
  /** Epoch ms the row became terminal. */
  endedAt?: number;
  /** On an ended row: bytes of it may still be in the store. Written with the end, and removed once they are gone. */
  left?: true;
}

export interface PointerRow {
  uploadId: string;
  epoch: string;
  size: number;
  name: string;
  mediaType: string;
  generation: string;
  /** `claiming`: a removal took the pointer and has not yet checked attachments again; it is resolved to
   *  `kept` or `deleting` before anything is removed. `deleting`: removal owns it. */
  state: "kept" | "claiming" | "deleting";
  claimedAt?: number;
}

export interface GenerationRow { generation: string; configId: string }

/** A row read with its revision, or the revision a write to a key without one must expect. `otherStore`:
 *  the row there is this service's own, for another store than the bound one (`artifact-index-rows.ts`). */
export type Read<T> = { value: T; revision: number } | { value: undefined; expect: number; otherStore?: string };

/** One exact key, deletion markers visible: the value of a live row, or the revision a create must
 *  expect (0 when the key never held a message, the latest message's revision otherwise). */
export async function readKey<T>(kv: IndexRows, key: string): Promise<Read<T>> {
  const e = await kv.get(key);
  if (e === null) return { value: undefined, expect: 0 };
  if (e.operation === "PUT") return { value: e.json<T>(), revision: e.revision };
  return { value: undefined, expect: e.revision, ...(e.store === undefined ? {} : { otherStore: e.store }) };
}

const expected = <T>(r: Read<T>): number => ("expect" in r ? r.expect : r.revision);

/** Write `value` at the revision `r` was read at. Returns the new revision, or undefined on a CAS loss. */
export async function writeAt<T extends object>(kv: IndexRows, key: string, r: Read<T>, value: T, guard: WriteGuard, what: string): Promise<number | undefined> {
  try { return await kv.put(key, value, { guard: () => guard(what), previousSeq: expected(r) }); }
  catch (e) { if (isCasLoss(e)) return undefined; throw e; }
}

/** Delete `key` only if it is still at `revision`. Returns false on a CAS loss. */
export async function deleteAt(kv: IndexRows, key: string, revision: number, guard: WriteGuard, what: string): Promise<boolean> {
  try { await kv.delete(key, { guard: () => guard(what), previousSeq: revision }); return true; }
  catch (e) { if (isCasLoss(e)) return false; throw e; }
}

/** The direct path's rows over one `artifact-data` connection's handles. */
export class DirectIndex {
  /** The generation marker as this service last read or wrote it here. Undefined while the index holds
   *  nothing of a direct store. */
  known: GenerationRow | undefined;

  constructor(readonly kv: { possess: IndexRows; reserve: IndexRows }) {}

  upload(uploadId: string): Promise<Read<UploadRow>> { return readKey<UploadRow>(this.kv.reserve, directUploadKey(uploadId)); }
  writeUpload(uploadId: string, r: Read<UploadRow>, row: UploadRow, guard: WriteGuard, what: string): Promise<number | undefined> {
    return writeAt(this.kv.reserve, directUploadKey(uploadId), r, row, guard, what);
  }

  pointer(digest: string): Promise<Read<PointerRow>> { return readKey<PointerRow>(this.kv.possess, directPointerKey(digest)); }
  writePointer(digest: string, r: Read<PointerRow>, row: PointerRow, guard: WriteGuard, what: string): Promise<number | undefined> {
    return writeAt(this.kv.possess, directPointerKey(digest), r, row, guard, what);
  }
  deletePointer(digest: string, revision: number, guard: WriteGuard): Promise<boolean> {
    return deleteAt(this.kv.possess, directPointerKey(digest), revision, guard, "the kept pointer delete");
  }

  async generation(): Promise<Read<GenerationRow>> {
    const r = await readKey<GenerationRow>(this.kv.possess, directGenerationKey());
    if (r.value !== undefined) this.known = r.value;
    return r;
  }
  async writeGeneration(r: Read<GenerationRow>, row: GenerationRow, guard: WriteGuard): Promise<number | undefined> {
    const revision = await writeAt(this.kv.possess, directGenerationKey(), r, row, guard, "the storage generation");
    if (revision !== undefined) this.known = row;
    return revision;
  }

  /** Create the marker. One that already exists is the same marker: a retry repairs a crash. */
  async markPending(digest: string, uploadId: string, guard: WriteGuard): Promise<void> {
    const key = directPendingKey(digest, uploadId);
    for (let attempt = 0; attempt < 4; attempt++) {
      const r = await readKey<Record<string, never>>(this.kv.reserve, key);
      if (r.value !== undefined) return;
      if ((await writeAt(this.kv.reserve, key, r, {}, guard, "the pending marker")) !== undefined) return;
    }
    throw new Error("the pending marker kept changing underneath its write; retry the commit");
  }
  async unmarkPending(digest: string, uploadId: string, guard: WriteGuard): Promise<void> {
    const key = directPendingKey(digest, uploadId);
    const r = await readKey<Record<string, never>>(this.kv.reserve, key);
    if (r.value !== undefined) await deleteAt(this.kv.reserve, key, r.revision, guard, "the pending marker delete");
  }

  /** This caller's possession and reservation rows for `digest`, deletion markers visible. */
  async callerRows(digest: string, caller: Caller): Promise<{ possession: Read<DirectPossession>; reservation: Read<DirectReservation> }> {
    const key = principalDigestKey(digest, caller);
    const [possession, reservation] = await Promise.all([readKey<DirectPossession>(this.kv.possess, key), readKey<DirectReservation>(this.kv.reserve, key)]);
    return { possession, reservation };
  }
  writePossession(digest: string, caller: Caller, r: Read<DirectPossession>, row: DirectPossession, guard: WriteGuard): Promise<number | undefined> {
    return writeAt(this.kv.possess, principalDigestKey(digest, caller), r, row, guard, "the possession row");
  }
  writeReservation(digest: string, caller: Caller, r: Read<DirectReservation>, row: DirectReservation, guard: WriteGuard): Promise<number | undefined> {
    return writeAt(this.kv.reserve, principalDigestKey(digest, caller), r, row, guard, "the reservation");
  }
  deletePossession(digest: string, caller: Caller, revision: number, guard: WriteGuard): Promise<boolean> {
    return deleteAt(this.kv.possess, principalDigestKey(digest, caller), revision, guard, "the possession delete");
  }
  deleteReservation(digest: string, caller: Caller, revision: number, guard: WriteGuard): Promise<boolean> {
    return deleteAt(this.kv.reserve, principalDigestKey(digest, caller), revision, guard, "the reservation delete");
  }
}

/** The possession row, with the direct path's ordering fields. */
export interface DirectPossession {
  size: number;
  name: string;
  mediaType: string;
  committedAt: number;
  reservationId: string;
  pointerEpoch?: string;
  publishedSeq?: number;
}

/** The reservation row, with the direct path's ordering fields. */
export interface DirectReservation {
  deadline: number;
  reservationId: string;
  pointerEpoch?: string;
  publishedSeq?: number;
}

/** Whether `row` belongs to a later publication of the same epoch than `seq`. */
export function outranks(row: { pointerEpoch?: string; publishedSeq?: number } | undefined, epoch: string, seq: number): boolean {
  return row !== undefined && row.pointerEpoch === epoch && typeof row.publishedSeq === "number" && row.publishedSeq > seq;
}
