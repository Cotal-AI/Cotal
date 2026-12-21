/**
 * The direct path's index rows (SPEC 13.23, revisions 3 and 4). Five key families
 * live in the existing index buckets beside the existing rows, and every key comes from `artifact-keys.ts`:
 *
 *  - upload row, reservation bucket, `=u.<uploadId>`: one direct upload from `put-begin` to its end;
 *  - pending marker, reservation bucket, `=p.<digestToken>.<uploadId>`: a commit that verified its
 *    stage, so the sweep keeps the digest until that upload settles;
 *  - kept pointer, possession bucket, `=k.<digestToken>`: the one durable object a digest is read from,
 *    and its epoch;
 *  - generation, possession bucket, `=g.current`: the storage generation every key of the space is under;
 *  - part list, possession bucket, `=l.<uploadId>_<attempt>.<row>`: the length and SHA-256 of each part
 *    of an object stored in parts, and each row's first offset, as the commit attempt that prepared it
 *    read them from the store.
 *
 * Writes follow one rule, because keys are deleted and written again: the expected revision is the one
 * just read with deletion markers visible. A key that never held a message is written at 0, a key
 * whose latest message is a delete or purge marker at that marker's revision, and a live key at its
 * revision. Reads that decide a write are leader-served `kv.get` on `artifact-data`. Every write runs
 * its guard immediately before the publish.
 */
import type { KV, KvEntry } from "@nats-io/kv";
import { isCasLoss, type ArtifactStorePartCheck } from "@cotal-ai/core";
import {
  directGenerationKey, directPartListKey, directPointerKey, directPendingKey, directUploadKey, principalDigestKey,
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
  /** Present on an upload in parts. Its `digest` is the empty string and its `size` 0 until a value is
   *  declared, at `put-begin` or at the commit's move to `finalizing`. */
  parts?: PartsState;
}

/** An upload in parts, as its row records it. */
export interface PartsState {
  /** Every part but the last holds this many bytes. Present only when `put-begin` declared `size`. */
  partSize?: number;
  /** The store's smallest and largest part, when `put-begin` declared no size and part lengths vary. */
  minPartSize?: number;
  maxPartSize?: number;
  maxParts: number;
  /** The ceiling when `put-begin` declared no size: its `maxSize`, or else the smaller of the store's
   *  largest object and its part count times its largest part. */
  maxSize?: number;
  /** With a ceiling: the sum of the lengths of every part link issued, a part sent again counted again.
   *  Every write of it is conditioned on the row's revision, so no two links pass the ceiling together. */
  issued?: number;
  /** The store's handle, recorded once the store started the upload. Every store request for the upload
   *  uses this value, never one a client sent. */
  handle?: string;
  /** When the store will end the upload if it is still incomplete, epoch ms, as its start answered. */
  storeEndsAt?: number;
  /** Epoch ms after which the upload is aborted whatever its deadline: 7 days after `put-begin`. */
  endsAt: number;
  /** The expiry, epoch ms, of each part link issued that may not have expired yet. */
  links: number[];
  /** Set by the move to `finalizing`: the digest the first phase settled and what it read. The row's own
   *  `digest` and `size` keep what `put-begin` declared until the move to `publishing`, so a restore
   *  leaves the upload as it began. */
  final?: { digest: string; size: number; count: number; partsDigest: string };
  /** The commit attempt that prepares the part list rows, set with `final`. */
  attempt?: string;
  /** Who works the row now: a commit or a resume, until `until` (epoch ms) at the latest. */
  hold?: { id: string; until: number };
  /** The `restoring` state of SPEC 13.23.5 **Undoing a commit**, kept on a `finalizing` row so that every
   *  reader that treats `finalizing` as live treats it so too. Set by a conditioned write before an undo
   *  removes anything: the row then only goes back to `open`, and is never completed or committed. */
  restoring?: boolean;
  /** Set on a row ended while the store may still hold its upload: each sweep aborts it until the store
   *  holds no such upload. */
  abortPending?: boolean;
}

/** What a pointer to an object stored in parts records about the object's part list. */
export interface PointerParts { partSize?: number; count: number; partsDigest: string; attempt: string }

export interface PointerRow {
  uploadId: string;
  epoch: string;
  size: number;
  name: string;
  mediaType: string;
  generation: string;
  /** Present when the object was stored in parts: it is that upload's own object, shared with no other. */
  parts?: PointerParts;
  /** `claiming`: a removal took the pointer and has not yet checked attachments again; it is resolved to
   *  `kept` or `deleting` before anything is removed. `deleting`: removal owns it. */
  state: "kept" | "claiming" | "deleting";
  claimedAt?: number;
}

export interface GenerationRow { generation: string; configId: string }

/** A row read with its revision, or the revision a write to an absent key must expect. */
export type Read<T> = { value: T; revision: number } | { value: undefined; expect: number };

const enc = new TextEncoder();
const json = (v: unknown): Uint8Array => enc.encode(JSON.stringify(v));

/** One exact key, deletion markers visible: the value of a live row, or the revision a create must
 *  expect (0 when the key never held a message, the marker's revision when it was deleted). */
export async function readKey<T>(kv: KV, key: string): Promise<Read<T>> {
  const e: KvEntry | null = await kv.get(key);
  if (e === null) return { value: undefined, expect: 0 };
  if (e.operation !== "PUT") return { value: undefined, expect: e.revision };
  try { return { value: e.json<T>(), revision: e.revision }; }
  catch { return { value: undefined, expect: e.revision }; }
}

const expected = <T>(r: Read<T>): number => ("expect" in r ? r.expect : r.revision);

/** Write `value` at the revision `r` was read at. Returns the new revision, or undefined on a CAS loss. */
export async function writeAt<T>(kv: KV, key: string, r: Read<T>, value: T, guard: WriteGuard, what: string): Promise<number | undefined> {
  guard(what);
  try { return await kv.put(key, json(value), { previousSeq: expected(r) }); }
  catch (e) { if (isCasLoss(e)) return undefined; throw e; }
}

/** Delete `key` only if it is still at `revision`. Returns false on a CAS loss. */
export async function deleteAt(kv: KV, key: string, revision: number, guard: WriteGuard, what: string): Promise<boolean> {
  guard(what);
  try { await kv.delete(key, { previousSeq: revision }); return true; }
  catch (e) { if (isCasLoss(e)) return false; throw e; }
}

/** The direct path's rows over one `artifact-data` connection's handles. */
export class DirectIndex {
  constructor(readonly kv: { possess: KV; reserve: KV }) {}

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

  generation(): Promise<Read<GenerationRow>> { return readKey<GenerationRow>(this.kv.possess, directGenerationKey()); }
  writeGeneration(r: Read<GenerationRow>, row: GenerationRow, guard: WriteGuard): Promise<number | undefined> {
    return writeAt(this.kv.possess, directGenerationKey(), r, row, guard, "the storage generation");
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

  /** Write one attempt's part list, create-only: each row holds up to {@link PART_LIST_ROW} parts' lengths
   *  and SHA-256 values and the offset of its first part. A row already there must hold the same values,
   *  so a resume repairs a list a stop cut short and never takes another list's values. Returns false
   *  when a row holds other values. */
  async writePartList(uploadId: string, attempt: string, parts: readonly ArtifactStorePartCheck[], guard: WriteGuard): Promise<boolean> {
    let offset = 0;
    for (let row = 0; row * PART_LIST_ROW < parts.length; row++) {
      const slice = parts.slice(row * PART_LIST_ROW, (row + 1) * PART_LIST_ROW);
      const value: PartListRow = { o: offset, p: packParts(slice) };
      for (const q of slice) offset += q.size;
      const key = directPartListKey(uploadId, attempt, row);
      const same = (v: PartListRow | undefined): boolean => v?.o === value.o && v.p === value.p;
      const r = await readKey<PartListRow>(this.kv.possess, key);
      if (r.value !== undefined) { if (!same(r.value)) return false; continue; }
      if ((await writeAt(this.kv.possess, key, r, value, guard, "a part list row")) === undefined) {
        if (!same((await readKey<PartListRow>(this.kv.possess, key)).value)) return false;
      }
    }
    return true;
  }

  /** One attempt's part list for `count` parts, each with its offset, or undefined when any row is
   *  missing or does not parse, or the offsets are not contiguous from 0. */
  async partList(uploadId: string, attempt: string, count: number): Promise<(ArtifactStorePartCheck & { offset: number })[] | undefined> {
    const out: (ArtifactStorePartCheck & { offset: number })[] = [];
    let offset = 0;
    for (let row = 0; row * PART_LIST_ROW < count; row++) {
      const r = await readKey<PartListRow>(this.kv.possess, directPartListKey(uploadId, attempt, row));
      if (r.value === undefined || r.value.o !== offset) return undefined;
      const parts = unpackParts(r.value.p);
      if (parts === undefined) return undefined;
      for (const q of parts) { out.push({ ...q, offset }); offset += q.size; }
    }
    return out.length === count ? out : undefined;
  }

  /** Remove one attempt's part list rows for `count` parts. Idempotent. */
  async removePartList(uploadId: string, attempt: string, count: number, guard: WriteGuard): Promise<void> {
    for (let row = 0; row * PART_LIST_ROW < count; row++) {
      const key = directPartListKey(uploadId, attempt, row);
      const r = await readKey<PartListRow>(this.kv.possess, key);
      if (r.value !== undefined) await deleteAt(this.kv.possess, key, r.revision, guard, "a part list row delete");
    }
  }
}

/** Parts per part list row. 64 parts of an 8-byte length and a 32-byte SHA-256 are 2,560 bytes, which
 *  base64 keeps, with the first part's offset, under the index bucket's 4 KiB row bound. */
export const PART_LIST_ROW = 64;

/** One part list row: `o`, the offset of its first part; `p`, each part's length as an 8-byte unsigned
 *  big-endian integer followed by its raw SHA-256, joined in part order, as base64. */
interface PartListRow { o: number; p: string }

function packParts(parts: readonly ArtifactStorePartCheck[]): string {
  return Buffer.concat(parts.map((q) => {
    const b = Buffer.alloc(40);
    b.writeBigUInt64BE(BigInt(q.size));
    Buffer.from(q.sha256.slice("sha256:".length), "hex").copy(b, 8);
    return b;
  })).toString("base64");
}

function unpackParts(packed: unknown): ArtifactStorePartCheck[] | undefined {
  if (typeof packed !== "string") return undefined;
  const raw = Buffer.from(packed, "base64");
  if (raw.length === 0 || raw.length % 40 !== 0) return undefined;
  const out: ArtifactStorePartCheck[] = [];
  for (let i = 0; i < raw.length; i += 40) {
    const size = raw.readBigUInt64BE(i);
    if (size < 1n || size > BigInt(Number.MAX_SAFE_INTEGER)) return undefined;
    out.push({ size: Number(size), sha256: `sha256:${raw.subarray(i + 8, i + 40).toString("hex")}` });
  }
  return out;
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
