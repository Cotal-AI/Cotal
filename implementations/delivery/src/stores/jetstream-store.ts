/**
 * The `jetstream` artifact store (plan section 4, C5; security S2, S10): the default store, the
 * space's own object stream on the broker, behind the `artifact-store` contract.
 *
 * Layout: chunk `i` of digest `h` is the one message on `$O.<obj>.C.<h>.<i>`, every chunk but the last
 * {@link ARTIFACT_STORE_CHUNK_BYTES} long whatever transport chunks carried the bytes, and the meta
 * record `{size, chunks, digest, name, mediaType}` is the one message on the stock meta subject
 * `$O.<obj>.M.<base64url("sha256:<h>")>`. Every write is create-only. Every read is a
 * last-by-subject DIRECT.GET on a named subject: no consumer, no enumeration, and no body that can
 * select another subject (the credential holds only the subject-scoped direct-get row, never the bare
 * one a `seq` read needs).
 *
 * An upload too large to hold until its commit is written as it arrives: chunk `k` of group
 * `g` of upload `u` of digest `h` is the one message on `$O.<obj>.C.<h>.<u>.<g>.<k>`, and the meta record then
 * carries `upload: u`. Until that record is there, nothing reads those chunks, and the sweep removes the ones no
 * upload and no record names. Each chunk carries when its upload ends at the latest ({@link UPLOAD_ENDS_HEADER}).
 *
 * Bytes are hashed BEFORE the meta record is written (S2): the meta record is the commit, and it is
 * written only for bytes this service hashed to the digest the caller declared. A crash between the
 * chunks and the meta leaves chunks with no meta, which the sweep reclaims behind its reservation.
 *
 * The store opens over two handles. Reads and writes use `data` (the `artifact-data` credential). The
 * delete side (filtered purges by subject) and the inventory (`STREAM.INFO` with a subjects filter)
 * use `sweeper` (the `artifact-sweeper` credential), which holds no `$O` publish and no read of object
 * bytes. Neither handle stands in for the other.
 */
import { headers, type NatsConnection } from "@nats-io/transport-node";
import { jetstream, jetstreamManager, type JetStreamManager } from "@nats-io/jetstream";
import {
  ARTIFACT_STORE_KIND, ARTIFACT_STORE_MAX_BLOCK_BYTES, artifactBucket, EpEnvelopeError, isCasLoss, objectStoreStream, registry,
  type ArtifactStore, type ArtifactStoreGuard, type ArtifactStoreHandles, type ArtifactStoreRecord, type ArtifactStoreSpace, type ArtifactStoreUploads,
} from "@cotal-ai/core";
import { digestToken } from "../artifact-keys.js";
import { JETSTREAM_ARTIFACT_STORE } from "./jetstream-name.js";

/** The size of every stored chunk but the last (E17). Storage framing is fixed and independent of how
 *  the bytes arrived: one digest names one byte string, so it names one chunk at every index, and a
 *  re-put or a retry of a partial commit writes exactly the chunks already there. */
export const ARTIFACT_STORE_CHUNK_BYTES = 64 * 1024;

/** Headroom under the data connection's `max_payload` for a chunk publish's headers. */
const STORE_HEADER_ALLOWANCE = 1024;

/** How many stored chunks an artifact of `size` bytes has, and the length of chunk `index`. */
export function storedChunkCount(size: number): number {
  return Math.ceil(size / ARTIFACT_STORE_CHUNK_BYTES);
}
function storedChunkLength(size: number, index: number): number {
  return Math.min(ARTIFACT_STORE_CHUNK_BYTES, size - index * ARTIFACT_STORE_CHUNK_BYTES);
}

/** Base64url with padding, the stock object store's encoding for meta subject names. */
const paddedBase64Url = (text: string): string => Buffer.from(text).toString("base64").replace(/\+/g, "-").replace(/\//g, "_");

/** `$O.<obj>.C.<h>.<i>`: chunk `index` of `digest`. */
export function chunkSubject(space: string, digest: string, index: number): string {
  if (!Number.isSafeInteger(index) || index < 0) throw new Error(`chunk index ${index} is not an unsigned integer`);
  return `$O.${artifactBucket(space)}.C.${digestToken(digest)}.${index}`;
}

/** `$O.<obj>.C.<h>.*`: every chunk of `digest` but those of an upload, the filter one purge removes them by. */
export function chunkFilter(space: string, digest: string): string {
  return `$O.${artifactBucket(space)}.C.${digestToken(digest)}.*`;
}

/** How many chunks of an upload share a subject group: 256 MiB of bytes. The broker takes no write to the store while
 *  a purge runs, and a purge of a whole 10 GB upload took it longer than a write waits for its answer. */
export const UPLOAD_GROUP_CHUNKS = 4096;

/** `$O.<obj>.C.<h>.<u>.<g>.*`: the chunks of group `group` of upload `uploadId` of `digest`, or of all its groups. */
export function uploadChunkFilter(space: string, digest: string, uploadId: string, group: number | "*"): string {
  if (!UPLOAD_ID.test(uploadId)) throw new Error("an upload id is 32 lowercase hex characters");
  return `$O.${artifactBucket(space)}.C.${digestToken(digest)}.${uploadId}.${group}.*`;
}

/** `$O.<obj>.C.<h>.<u>.<g>.<k>`: chunk `index` of upload `uploadId` of `digest`, as chunk `k` of group `g`. */
export function uploadChunkSubject(space: string, digest: string, uploadId: string, index: number): string {
  if (!Number.isSafeInteger(index) || index < 0) throw new Error(`chunk index ${index} is not an unsigned integer`);
  return uploadChunkFilter(space, digest, uploadId, Math.floor(index / UPLOAD_GROUP_CHUNKS)).slice(0, -1) + String(index % UPLOAD_GROUP_CHUNKS);
}
const UPLOAD_ID = /^[0-9a-f]{32}$/;
/** On each chunk of an upload: when the upload ends at the latest, in Unix milliseconds. */
export const UPLOAD_ENDS_HEADER = "Cotal-Upload-Ends";

/** How often the search for chunks without a chunk 0 goes on to the next of the {@link UPLOAD_GROUP_CHUNKS} places in
 *  a group. It has been at every place after three and a half days. */
const UPLOAD_LOOK_MS = 75_000;
/** How many places the first inventory after a start looks at. */
const UPLOAD_LOOKS = 8;
/** How many places one inventory looks at at most. The next one goes on after them, so none is left out, however late an
 *  inventory comes. */
const UPLOAD_LOOKS_AT_ONCE = 256;

/** The stock meta subject for `digest`. */
export function metaSubject(space: string, digest: string): string {
  return `$O.${artifactBucket(space)}.M.${paddedBase64Url(`sha256:${digestToken(digest)}`)}`;
}

/** The digest a meta subject names, or `undefined` for one this layout did not write. */
function digestOfMetaSubject(space: string, subject: string): string | undefined {
  const prefix = `$O.${artifactBucket(space)}.M.`;
  if (!subject.startsWith(prefix)) return undefined;
  const name = Buffer.from(subject.slice(prefix.length), "base64url").toString();
  return /^sha256:[0-9a-f]{64}$/.test(name) ? name : undefined;
}

/** The digest a chunk subject names, or `undefined` for one this layout did not write. */
function digestOfChunkSubject(space: string, subject: string): string | undefined {
  const m = new RegExp(`^\\$O\\.${artifactBucket(space).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.C\\.([0-9a-f]{64})\\.\\d+$`).exec(subject);
  return m ? `sha256:${m[1]}` : undefined;
}

/** An upload the store holds, and the subject of the chunk that showed it. */
interface UploadFound { digest: string; uploadId: string; subject: string }

/** The headers of a write that lands only where nothing is yet. */
const createOnly = () => { const h = headers(); h.set("Nats-Expected-Last-Subject-Sequence", "0"); return h; };

/** The store over one space's `artifact-data` and `artifact-sweeper` connections. */
export class ArtifactObjects implements ArtifactStoreSpace {
  readonly blockBytes = ARTIFACT_STORE_CHUNK_BYTES;
  private jsm?: JetStreamManager;
  private sweeperJsm?: JetStreamManager;
  /** The upload that holds a digest's bytes, as its record said when it was last read. */
  private readonly keptUploads = new Map<string, string>();
  /** Uploads found by another chunk than chunk 0, with the subject of that chunk, until they are removed. */
  private readonly headless = new Map<string, UploadFound>();
  /** The last place the search for them has been at, counted from the clock's beginning; 0 before the first look. */
  private looked = 0;
  constructor(private readonly nc: NatsConnection, private readonly space: string, private readonly sweeper: NatsConnection, private readonly now: () => number = Date.now) {}

  private async manager(): Promise<JetStreamManager> {
    // `checkAPI: false`: the credential holds no account-info read beyond `$JS.API.INFO`, and needs none.
    this.jsm ??= await jetstreamManager(this.nc, { checkAPI: false });
    return this.jsm;
  }

  private async sweeperManager(): Promise<JetStreamManager> {
    this.sweeperJsm ??= await jetstreamManager(this.sweeper, { checkAPI: false });
    return this.sweeperJsm;
  }

  /** The commit record, or `undefined` when the digest has no live meta. A last-by-subject direct get. The record is
   *  written once and purged once, so its message's stream sequence is its `commitId`. */
  async stat(digest: string): Promise<ArtifactStoreRecord | undefined> {
    const stored = await this.stored(digest);
    const found = typeof stored === "string" ? undefined : stored;
    if (found?.upload === undefined) this.keptUploads.delete(digest);
    else this.keptUploads.set(digest, found.upload);
    return found?.record;
  }

  private async stored(digest: string): Promise<{ record: ArtifactStoreRecord; upload?: string } | "absent" | "unreadable"> {
    const m = await (await this.manager()).direct.getMessage(objectStoreStream(artifactBucket(this.space)), { last_by_subj: metaSubject(this.space, digest) });
    if (m === null) return "absent";
    let o: Partial<Omit<ArtifactStoreRecord, "blocks">> & { chunks?: number; deleted?: boolean; upload?: unknown };
    try { o = JSON.parse(m.string()); } catch { return "unreadable"; }
    if (typeof o !== "object" || o === null || o.deleted === true || o.digest !== digest || !Number.isSafeInteger(o.size) || !Number.isSafeInteger(o.chunks)
      || typeof o.name !== "string" || typeof o.mediaType !== "string") return "unreadable";
    if (o.upload !== undefined && (typeof o.upload !== "string" || !UPLOAD_ID.test(o.upload))) return "unreadable";
    return { record: { digest, size: o.size!, blocks: o.chunks!, name: o.name, mediaType: o.mediaType, commitId: String(m.seq) }, upload: o.upload };
  }

  /** The commit record of `digest` as far as it is proven to be the current one. A direct get can be answered by a
   *  replica that is behind, and this connection can't ask the leader for the record itself. The leader does say
   *  whether anything is there, and how many replicas can answer. The replica count is read after the record, so
   *  this takes for granted that nobody lowers it between those two reads. With more than one replica the answer
   *  for a stored record is always `unknown`, and the sweep keeps a repeated upload's blocks on disk until the
   *  digest itself is removed. */
  private async provenRecord(digest: string): Promise<{ uploadId?: string } | "absent" | "unknown"> {
    const stored = await this.stored(digest);
    if (stored === "unreadable") return "unknown";
    const subject = metaSubject(this.space, digest);
    const { state, config } = await (await this.sweeperManager()).streams.info(objectStoreStream(artifactBucket(this.space)), { subjects_filter: subject });
    if (stored === "absent") return Object.keys(state.subjects ?? {}).length === 0 ? "absent" : "unknown";
    return config.num_replicas === 1 ? { uploadId: stored.upload } : "unknown";
  }

  /** Chunk `index` of `digest`, or `undefined` when it is gone. A last-by-subject direct get. */
  private async readChunk(digest: string, index: number, uploadId?: string): Promise<Uint8Array | undefined> {
    const subject = uploadId === undefined ? chunkSubject(this.space, digest, index) : uploadChunkSubject(this.space, digest, uploadId, index);
    const m = await (await this.manager()).direct.getMessage(objectStoreStream(artifactBucket(this.space)), { last_by_subj: subject });
    return m === null ? undefined : m.data;
  }

  /** Bytes `[offset, offset + length)` of `digest`: one direct get per stored chunk the range touches,
   *  sliced and joined, or `undefined` as soon as one is gone. A range that is not a positive length
   *  of at most 1 MiB at a non-negative offset refuses, and so does a range past the artifact's end.
   *  The end is known without an extra read while the chunks are there: a chunk shorter than the
   *  range needs is the last one. Only when a chunk is missing does the store read the commit record,
   *  to tell a range past the end (refused) from bytes that are gone (`undefined`). So the handler's
   *  aligned read stays one direct get. */
  async read(digest: string, offset: number, length: number): Promise<Uint8Array | undefined> {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length <= 0 || length > ARTIFACT_STORE_MAX_BLOCK_BYTES)
      throw new Error(`artifacts: the jetstream store cannot read ${length} bytes at offset ${offset}`);
    const pastEnd = () => new Error(`artifacts: a read to byte ${offset + length}: the range is past the artifact`);
    const first = Math.floor(offset / ARTIFACT_STORE_CHUNK_BYTES), last = Math.floor((offset + length - 1) / ARTIFACT_STORE_CHUNK_BYTES);
    const parts: Uint8Array[] = [];
    const uploadId = this.keptUploads.get(digest);
    for (let i = first; i <= last; i++) {
      const c = await this.readChunk(digest, i, uploadId);
      if (c === undefined) {
        const meta = await this.stat(digest);
        // The record names other chunks than the ones looked for: read those.
        if (meta !== undefined && this.keptUploads.get(digest) !== uploadId) return this.read(digest, offset, length);
        if (meta !== undefined && offset + length > meta.size) throw pastEnd();
        return undefined;
      }
      const from = i === first ? offset - i * ARTIFACT_STORE_CHUNK_BYTES : 0;
      const to = i === last ? offset + length - i * ARTIFACT_STORE_CHUNK_BYTES : c.byteLength;
      if (to > c.byteLength || (i < last && c.byteLength !== ARTIFACT_STORE_CHUNK_BYTES)) throw pastEnd();
      parts.push(from === 0 && to === c.byteLength ? c : c.subarray(from, to));
    }
    return parts.length === 1 ? parts[0]! : Buffer.concat(parts);
  }

  /** Why this connection cannot store an artifact of `size` bytes, or `undefined` when it can: the
   *  broker's message limit must carry the artifact's largest stored chunk (`size` up to
   *  {@link ARTIFACT_STORE_CHUNK_BYTES}) plus {@link STORE_HEADER_ALLOWANCE} bytes of headers (E23). Asked at
   *  `put-begin`, before any byte is staged, and again under the commit's digest lock, before its
   *  reservation. */
  admits(size: number): string | undefined {
    const max = this.nc.info?.max_payload;
    const need = Math.min(size, ARTIFACT_STORE_CHUNK_BYTES) + STORE_HEADER_ALLOWANCE;
    return typeof max === "number" && max < need
      ? `the broker's payload limit is too small for this artifact: its max_payload is ${max} bytes, and storing ${size} bytes needs at least ${need} (the largest stored chunk plus ${STORE_HEADER_ALLOWANCE} bytes of headers)`
      : undefined;
  }

  /** Write `blocks`, the bytes of `meta.digest` in storage framing, then its meta record. The caller
   *  has already hashed the bytes to the digest. `guard` runs before every publish, so the serve fence
   *  can refuse a write that has not started. Blocks not in storage framing (every block but the last
   *  exactly {@link ARTIFACT_STORE_CHUNK_BYTES}, none empty) are refused before any publish.
   *
   *  Every publish is create-only (expected last subject sequence 0), so nothing is ever stacked or
   *  replaced. A chunk subject that already holds a message is read back and must hold exactly these
   *  bytes: the framing is fixed, so an equal chunk is the same commit's, and a different one means
   *  the subject holds something this layout did not write, which refuses the commit before its meta
   *  record. A meta record already there must describe the same size and chunk count; it is kept as
   *  it is (E17). */
  async put(meta: Omit<ArtifactStoreRecord, "blocks" | "size">, blocks: readonly Uint8Array[], guard: ArtifactStoreGuard): Promise<ArtifactStoreRecord> {
    const size = blocks.reduce((n, b) => n + b.byteLength, 0);
    if (blocks.some((b, i) => b.byteLength !== storedChunkLength(size, i)) || blocks.length !== storedChunkCount(size))
      throw new Error(`the bytes of ${meta.digest} are not in storage framing; nothing was written`);
    // The caller checked the same limit before its reservation; a limit that moved in between is a
    // failure after that write, so it says so.
    const tooSmall = this.admits(size);
    if (tooSmall !== undefined) throw new EpEnvelopeError("resource-exhausted", tooSmall, undefined, "unknown");
    const record: ArtifactStoreRecord = { ...meta, size, blocks: blocks.length };
    // The stored JSON keeps its `chunks` key, so nothing already stored changes shape; in memory the
    // count is the contract's `blocks`.
    const stored = { digest: record.digest, name: record.name, mediaType: record.mediaType, size, chunks: blocks.length };
    for (const [i, chunk] of blocks.entries()) {
      guard(`chunk ${i}`);
      await this.writeChunk(meta.digest, i, chunk);
    }
    return this.writeRecord(record, stored, guard);
  }

  /** Publish one chunk create-only. One already there must hold exactly these bytes. */
  private async writeChunk(digest: string, index: number, chunk: Uint8Array, uploadId?: string, endsAt?: number): Promise<void> {
    const subject = uploadId === undefined ? chunkSubject(this.space, digest, index) : uploadChunkSubject(this.space, digest, uploadId, index);
    const h = createOnly();
    if (endsAt !== undefined) h.set(UPLOAD_ENDS_HEADER, String(endsAt));
    try { await jetstream(this.nc).publish(subject, chunk, { headers: h }); }
    catch (e) {
      if (!isCasLoss(e)) throw e;
      const there = await this.readChunk(digest, index, uploadId);
      if (there === undefined || Buffer.compare(Buffer.from(there), Buffer.from(chunk)) !== 0)
        throw new Error(`chunk ${index} of ${digest} already holds different bytes; nothing was committed over it`);
    }
  }

  /** Publish the meta record create-only. One already there must describe the same bytes, and is kept. */
  private async writeRecord(record: ArtifactStoreRecord, stored: object, guard: ArtifactStoreGuard): Promise<ArtifactStoreRecord> {
    guard("the meta record");
    try { return { ...record, commitId: String((await jetstream(this.nc).publish(metaSubject(this.space, record.digest), JSON.stringify(stored), { headers: createOnly() })).seq) }; }
    catch (e) {
      if (!isCasLoss(e)) throw e;
      const there = await this.stat(record.digest);
      if (there === undefined || there.size !== record.size || there.blocks !== record.blocks)
        throw new Error(`the meta record of ${record.digest} already describes ${there ? `${there.size} bytes in ${there.blocks} chunks` : "something unreadable"}; nothing was committed over it`);
      return there;
    }
  }

  /** Uploads written as they arrive. The delete side and the inventory use the sweeper connection. */
  readonly uploads: ArtifactStoreUploads = {
    putBlock: async (digest, uploadId, index, bytes, guard, endsAt) => {
      guard(`chunk ${index}`);
      await this.writeChunk(digest, index, bytes, uploadId, endsAt);
    },
    holdsBlock: async (digest, uploadId, index) => {
      const info = await (await this.sweeperManager()).streams.info(objectStoreStream(artifactBucket(this.space)), { subjects_filter: uploadChunkSubject(this.space, digest, uploadId, index) });
      return Object.keys(info.state.subjects ?? {}).length > 0;
    },
    keep: (record, uploadId, guard) => {
      const { digest, name, mediaType, size, blocks } = record;
      return this.writeRecord(record, { digest, name, mediaType, size, chunks: blocks, upload: uploadId }, guard);
    },
    record: (digest) => this.provenRecord(digest),
    list: async () => {
      // The caller sends no other block before block 0 landed (`StagingLedger.write`) or after it is gone
      // (`StagingLedger.ready`), so block 0 finds every upload but one with a block that was still on its way when the
      // others were removed.
      const found = await this.uploadsWith(0, 0);
      // That one is found by any block. The names of all blocks are too many to ask for, so each look asks for those at
      // one place of every group. The clock says which place, so a service that starts again does not begin anew.
      const now = Math.floor(this.now() / UPLOAD_LOOK_MS);
      // `looked` is ahead of the clock when that was set back: go on from the clock.
      const from = this.looked === 0 ? now - UPLOAD_LOOKS : Math.max(Math.min(this.looked, now), now - UPLOAD_GROUP_CHUNKS);
      this.looked = from;
      for (const to = Math.min(now, from + UPLOAD_LOOKS_AT_ONCE); this.looked < to; this.looked++)
        for (const u of await this.uploadsWith("*", (this.looked + 1) % UPLOAD_GROUP_CHUNKS)) this.headless.set(u.uploadId, u);
      for (const { uploadId } of found) this.headless.delete(uploadId);
      return [...found, ...this.headless.values()].map(({ digest, uploadId }) => ({ digest, uploadId }));
    },
    endsAt: async (digest, uploadId) => {
      const m = await (await this.manager()).direct.getMessage(objectStoreStream(artifactBucket(this.space)), { last_by_subj: this.headless.get(uploadId)?.subject ?? uploadChunkSubject(this.space, digest, uploadId, 0) });
      const at = m?.header?.get(UPLOAD_ENDS_HEADER) ?? "";
      return /^\d{1,15}$/.test(at) ? Number(at) : undefined;
    },
    remove: async (digest, uploadId, guard) => {
      // The last group first, so what a cut-off removal leaves is still an upload with a block 0, which `list` finds.
      const jsm = await this.sweeperManager(), stream = objectStoreStream(artifactBucket(this.space));
      const stored = async (filter: string) => Object.keys((await jsm.streams.info(stream, { subjects_filter: filter })).state.subjects ?? {});
      let last = -1;
      for (const s of await stored(uploadChunkFilter(this.space, digest, uploadId, "*").slice(0, -1) + "0")) {
        const group = Number(s.split(".").at(-2));
        if (Number.isSafeInteger(group)) last = Math.max(last, group);
      }
      // Groups whose first chunk never landed can follow that one. Fewer blocks than a group has are on their way at
      // once, and none is sent after one that is gone (`StagingLedger.ready`). So each group before the last one holds
      // some, and the first empty one ends the upload.
      while ((await stored(uploadChunkFilter(this.space, digest, uploadId, last + 1))).length > 0) last++;
      for (let group = Math.max(last, 0); group >= 0; group--) {
        guard("the upload purge");
        // The last purge takes every group, so also a block that landed in one of them after its own purge.
        await jsm.streams.purge(stream, { filter: uploadChunkFilter(this.space, digest, uploadId, group === 0 ? "*" : group) });
      }
      this.headless.delete(uploadId);
    },
  };

  /** The uploads that have a chunk at place `k` of `group`, or of any group. Names only. */
  private async uploadsWith(group: 0 | "*", k: number): Promise<UploadFound[]> {
    const prefix = `$O.${artifactBucket(this.space)}.C.`;
    const info = await (await this.sweeperManager()).streams.info(objectStoreStream(artifactBucket(this.space)), { subjects_filter: `${prefix}*.*.${group}.${k}` });
    return Object.keys(info.state.subjects ?? {}).flatMap((subject) => {
      const [digest, uploadId] = subject.slice(prefix.length).split(".") as [string, string];
      return /^[0-9a-f]{64}$/.test(digest) && UPLOAD_ID.test(uploadId) ? [{ digest: `sha256:${digest}`, uploadId, subject }] : [];
    });
  }

  /** Purge `digest`'s meta subject on the sweeper connection. The guard runs after the manager is
   *  ready and immediately before the purge request (E18). */
  async removeRecord(digest: string, guard: ArtifactStoreGuard): Promise<void> {
    const jsm = await this.sweeperManager();
    guard("the meta purge");
    await jsm.streams.purge(objectStoreStream(artifactBucket(this.space)), { filter: metaSubject(this.space, digest) });
  }

  /** Purge every chunk subject of `digest` on the sweeper connection, guarded as {@link removeRecord}. */
  async removeBytes(digest: string, guard: ArtifactStoreGuard): Promise<void> {
    const jsm = await this.sweeperManager();
    guard("the chunk purge");
    await jsm.streams.purge(objectStoreStream(artifactBucket(this.space)), { filter: chunkFilter(this.space, digest) });
  }

  /** Every digest with a chunk or a meta subject in the object stream, from `STREAM.INFO` subject
   *  counts on the sweeper connection: names only, no object bytes. The chunks of an upload are not asked
   *  for: a large one has hundreds of thousands, and its record names its digest. */
  async digests(): Promise<string[]> {
    const jsm = await this.sweeperManager();
    const out = new Set<string>();
    for (const filter of ["C.*.*", "M.*"]) {
      const info = await jsm.streams.info(objectStoreStream(artifactBucket(this.space)), { subjects_filter: `$O.${artifactBucket(this.space)}.${filter}` });
      for (const subject of Object.keys(info.state.subjects ?? {})) {
        const d = digestOfChunkSubject(this.space, subject) ?? digestOfMetaSubject(this.space, subject);
        if (d) out.add(d);
      }
    }
    return [...out];
  }

  /** The object stream's `STREAM.INFO` on the data connection, refusing by credential and stream. */
  async prove(): Promise<void> {
    const stream = objectStoreStream(artifactBucket(this.space));
    try { await (await this.manager()).streams.info(stream); }
    catch (e) { throw new Error(`artifact-data cannot read stream ${stream} (${(e as Error).message})`); }
  }
}

/** A handle the jetstream store needs, by name, or a refusal naming it. */
function connectionHandle(handles: ArtifactStoreHandles, name: "data" | "sweeper"): NatsConnection {
  const h = handles[name];
  if (h === null || typeof h !== "object") throw new Error(`artifacts: the jetstream store needs its "${name}" handle`);
  return h as NatsConnection;
}

/** The `jetstream` store: one space's object stream, over its `data` and `sweeper` connections. */
export const jetstreamArtifactStore: ArtifactStore = {
  kind: ARTIFACT_STORE_KIND,
  name: JETSTREAM_ARTIFACT_STORE,
  blockBytes: ARTIFACT_STORE_CHUNK_BYTES,
  open(space, handles) {
    return new ArtifactObjects(connectionHandle(handles, "data"), space, connectionHandle(handles, "sweeper"));
  },
};

registry.register(jetstreamArtifactStore);
