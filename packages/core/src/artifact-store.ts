/**
 * The artifact store contract (artifact plane 0.4; kind name a draft). Where an artifact's bytes sit
 * is a registered store. The delivery daemon keeps every authorization decision and all three index
 * stores, and reads and writes bytes only through this contract. A space is bound to one store by
 * name. A name nobody registered refuses, and nothing falls back to another store.
 *
 * The contract knows blocks, byte ranges and digests. It names no transport: a store gets the
 * handles the daemon holds for the space as an opaque map, and reads only the entries it needs.
 */
import { createHash } from "node:crypto";
import type { Extension } from "./registry.js";

/** Draft name, one constant so a rename is one line. */
export const ARTIFACT_STORE_KIND = "artifact-store";

/** The largest block a store may write in, and the largest range one `read` may ask for. */
export const ARTIFACT_STORE_MAX_BLOCK_BYTES = 1024 * 1024;

/** A stored artifact: what the store verified, not what any message claims. */
export interface ArtifactStoreRecord {
  /** `sha256:<hex>`. */
  digest: string;
  /** Bytes. */
  size: number;
  /** How many stored blocks hold the bytes, as recorded at commit: `ceil(size / blockBytes)`. */
  blocks: number;
  name: string;
  mediaType: string;
  /** On a direct store, the kept object's epoch: random, set when the object is kept, never reused.
   *  A possession or reservation counts only at the epoch its record shows. Absent on other stores. */
  epoch?: string;
  /** On a store without an epoch, what tells this commit record from a later one of the same digest: it stays while
   *  the record is kept, also when the same bytes are put again, and is never reused. A share is for this record
   *  only. Absent on a store that cannot tell them apart: `share` is refused there. */
  commitId?: string;
}

/** Called immediately before one write or removal effect. Throws to stop it. */
export type ArtifactStoreGuard = (what: string) => void;

/** One space's store, opened over the handles the daemon holds for that space. */
export interface ArtifactStoreSpace {
  /** The block size this store writes in: the value its {@link ArtifactStore.blockBytes} declares. */
  readonly blockBytes: number;
  /** Why this store cannot hold an artifact of `size` bytes now, or undefined. Takes the size only,
   *  never a digest, so it cannot answer whether an artifact exists. A size and transport check, not
   *  admission. Asked before staging and again before a commit's first write. */
  admits(size: number): string | undefined;
  /** Write bytes already hashed to `record.digest`, in blocks of `blockBytes`. `guard` runs
   *  immediately before every write. Create-only: a block already stored must hold the same bytes,
   *  else the write refuses before its commit record; an existing commit record is kept. A limit
   *  that moved since `admits` refuses with outcome unknown. */
  put(record: Omit<ArtifactStoreRecord, "blocks" | "size">, blocks: readonly Uint8Array[], guard: ArtifactStoreGuard): Promise<ArtifactStoreRecord>;
  /** The committed record, or undefined (absent, deleted, or a commit that never finished). */
  stat(digest: string): Promise<ArtifactStoreRecord | undefined>;
  /** Exactly `length` bytes of `digest` starting at byte `offset`, at any offset and any length
   *  inside the artifact, or undefined when any of those bytes is gone. `length` is a positive
   *  integer of at most {@link ARTIFACT_STORE_MAX_BLOCK_BYTES}, and `offset + length` is at most the
   *  artifact's size; a range outside that refuses rather than reading past the end. */
  read(digest: string, offset: number, length: number): Promise<Uint8Array | undefined>;
  /** Remove the commit record. Idempotent. After it, `stat` answers undefined. `guard` runs
   *  immediately before the removal's effect, after any setup the store awaits. */
  removeRecord(digest: string, guard: ArtifactStoreGuard): Promise<void>;
  /** Remove the bytes, except those of {@link uploads}. Idempotent. `guard` runs as for {@link removeRecord}. A cut between the two
   *  removals leaves bytes that {@link digests} still finds. */
  removeBytes(digest: string, guard: ArtifactStoreGuard): Promise<void>;
  /** Every digest the store holds a commit record or bytes for, committed or not (a blocks-only cut
   *  included). Blocks of {@link uploads} do not count: {@link ArtifactStoreUploads.list} names those.
   *  Names only, no bytes. */
  digests(): Promise<string[]>;
  /** Prove this store is reachable with the handles it was opened over, refusing by name. A store that
   *  writes while it proves runs `guard` immediately before each write; the daemon passes the bind's own
   *  still-ours check, so a candidate that lost its lease stops writing. */
  prove(guard?: ArtifactStoreGuard): Promise<void>;
  /** Present on a store that takes an upload block by block as it arrives. The daemon uses it for an upload too
   *  large to hold until its commit, and refuses one on a store without it. */
  readonly uploads?: ArtifactStoreUploads;
  /** Present on a store that takes bytes directly. The daemon then reaches the bytes only through this
   *  facet, and the digest-keyed methods above refuse. */
  readonly direct?: ArtifactStoreDirect;
  /** Release what {@link prove} opened. The daemon calls it once nothing uses this space any more: for a
   *  candidate that is not installed, for a replaced set after its requests and its sweep pass finished,
   *  and at the endpoint's close. A caller that proves once and keeps nothing calls it too. Idempotent. */
  close?(): void;
}

/** Uploads a store takes before their bytes are proven. A block belongs to one upload of one declared digest,
 *  and nothing reads it until {@link ArtifactStoreUploads.keep} made that upload the digest's bytes. */
export interface ArtifactStoreUploads {
  /** Write block `index` of `uploadId`. Create-only: the same block again succeeds, other bytes refuse. `guard`
   *  runs before the call first waits for anything. The daemon sends the blocks in order. It sends no other block of
   *  an upload before its block 0 landed, and none once {@link holdsBlock} said that one is gone. A block that was
   *  on its way when {@link remove} ran can still land after it. `endsAt` is when the upload ends at the latest, in
   *  Unix milliseconds. It comes with every block, and the store keeps it with the block. */
  putBlock(digest: string, uploadId: string, index: number, bytes: Uint8Array, guard: ArtifactStoreGuard, endsAt?: number): Promise<void>;
  /** Whether block `index` of `uploadId` is stored now. The answer comes from where writes go, never from a copy
   *  that may be behind. */
  holdsBlock(digest: string, uploadId: string, index: number): Promise<boolean>;
  /** Write the commit record that makes the blocks of `uploadId` the bytes of `record.digest`. The caller has
   *  hashed them to it. A record already there is kept, and then the blocks of `uploadId` stay unread. */
  keep(record: ArtifactStoreRecord, uploadId: string, guard: ArtifactStoreGuard): Promise<ArtifactStoreRecord>;
  /** What the commit record of `digest` says: the upload whose blocks are its bytes, or none when they are stored
   *  otherwise. `absent` only when nothing is stored in the record's place. `unknown` when what is there can't be
   *  read, or may not be the newest. */
  record(digest: string): Promise<{ uploadId?: string } | "absent" | "unknown">;
  /** Every upload the store holds blocks for, kept or not. Names only, no bytes. One that has lost its block 0 may
   *  be missing from an answer, but not for good: nothing else finds it, and its blocks would stay. */
  list(): Promise<{ digest: string; uploadId: string }[]>;
  /** The `endsAt` that the blocks of `uploadId` came with, also when block 0 is gone. `undefined` when they came with
   *  none or it can't be read. */
  endsAt(digest: string, uploadId: string): Promise<number | undefined>;
  /** Remove the blocks of `uploadId`. Idempotent. A removal that is cut off takes from the end: no block of the
   *  upload goes in a later step than one before it, and block 0 goes in the last step. The store may count on the
   *  order in which {@link putBlock} sends the blocks to find the last one. */
  remove(digest: string, uploadId: string, guard: ArtifactStoreGuard): Promise<void>;
}

/** A short-lived link and the exact headers signed into it. A bearer: never logged or stored. */
export interface ArtifactStoreLink { url: string; headers: Record<string, string>; expiresAt: string }

/** Absolute Unix second included in the store's signed authorization. */
export interface ArtifactStoreLinkDeadline { readonly notAfter: number }

/** What a store holds at one key, by its own account. */
export interface ArtifactStoredObject {
  size: number;
  /** The stored SHA-256 as `sha256:<hex>`, or undefined when the store recorded none. */
  sha256?: string;
  /** The stored checksum type, such as `FULL_OBJECT` or `COMPOSITE`, or undefined when none is reported. */
  checksumType?: string;
  /** The store's validator for this exact object. */
  etag: string;
  contentType?: string;
  contentDisposition?: string;
  cacheControl?: string;
  contentEncoding?: string;
  tagCount: number;
}

/** A key the store listed, with the store's own modification time. */
export interface ArtifactStoreDated<T> { key: T; lastModifiedMs: number }

/** A direct store's operations for one storage generation. Every key is built from validated tokens
 *  under that generation. Every mutating call runs `guard` immediately before each send. */
export interface ArtifactStoreDirectAt {
  /** A PUT link for the stage key of `uploadId`, with the SHA-256, the length, create-only and the
   *  content type signed in. */
  uploadLink(uploadId: string, digest: string, size: number, options?: ArtifactStoreLinkDeadline): Promise<ArtifactStoreLink>;
  /** The stage object, or "absent" only when the store proved it absent. Anything ambiguous throws. */
  staged(uploadId: string): Promise<ArtifactStoredObject | "absent">;
  /** The durable copy of (digest, uploadId), or "absent" as for {@link staged}. */
  durable(digest: string, uploadId: string): Promise<ArtifactStoredObject | "absent">;
  /** Copy the stage to its durable key in the store, conditioned on `sourceEtag`, with safe metadata. */
  copy(uploadId: string, digest: string, sourceEtag: string, guard: ArtifactStoreGuard): Promise<void>;
  /** A GET link for one closed range of the durable copy of (digest, uploadId). Signs locally. */
  rangeLink(digest: string, uploadId: string, offset: number, length: number, options?: ArtifactStoreLinkDeadline): Promise<ArtifactStoreLink>;
  /** Put an empty object in the place of the stage of an ended upload, in one step. Its bytes go, and its key
   *  stays taken, so its link stores nothing again. */
  emptyStaged(uploadId: string, guard: ArtifactStoreGuard): Promise<void>;
  /** Delete the stage of `uploadId`. Deleting what is not there succeeds, here and in {@link removeDurable}: a caller
   *  that got no answer asks again. */
  removeStaged(uploadId: string, guard: ArtifactStoreGuard): Promise<void>;
  removeDurable(digest: string, uploadId: string, guard: ArtifactStoreGuard): Promise<void>;
  /** Names only: stage upload ids and durable (digest, uploadId) pairs, with the store's times. */
  inventory(): Promise<{ staged: ArtifactStoreDated<string>[]; durable: ArtifactStoreDated<{ digest: string; uploadId: string }>[] }>;
}

/** The direct facet of a store that takes bytes itself (SPEC 13.23 revision 3). */
export interface ArtifactStoreDirect {
  /** The longest a link stays usable for starting a request, in seconds: at most 300. */
  readonly linkTtlSeconds: number;
  readonly supportsUploadLinkDeadline?: true;
  readonly supportsRangeLinkDeadline?: true;
  /** The store's own time in Unix milliseconds, as its latest answer told it. It signs a range link by this time,
   *  so a link lasts as long as it should where this computer's clock is wrong. With this and
   *  {@link supportsRangeLinkDeadline} the daemon ends a range link after 30 seconds. Without one of them a range link
   *  lasts for {@link linkTtlSeconds}, also after the agent it was made for lost the right to it. */
  now?(): number;
  /** The largest object that one upload and one copy can make, in bytes. Absent: 256 MiB (`ARTIFACT_MAX_BYTES`). */
  readonly maxObjectBytes?: number;
  /** Identifies the bound location. Records carry it. */
  readonly configId: string;
  /** The operations under one storage generation, which the daemon allocates. */
  at(generation: string): ArtifactStoreDirectAt;
  /** Run this store's bind-time or daily proof against the bound location. Refuses by name. */
  prove(level: "bind" | "daily", guard: ArtifactStoreGuard): Promise<void>;
  /** Remove proof objects older than `beforeEpochMs`. Needs no generation. */
  sweepProofs(beforeEpochMs: number, guard: ArtifactStoreGuard): Promise<number>;
}

/** The opaque handles a store opens over. The daemon passes what it holds; a store reads only the
 *  entries it needs and refuses by name when one is missing. Core gives this no shape beyond a map. */
export type ArtifactStoreHandles = Readonly<Record<string, unknown>>;

/** What a store reads from its material, without reaching the store. Settings are what an operator may
 *  see; never a key, a key id, or any part of one. */
export interface ArtifactStoreInspection {
  /** Identifies the location the material names, when the store has one (a direct store's configId). */
  configId?: string;
  /** The material's non-secret settings, by name. */
  settings: Readonly<Record<string, string | number | boolean>>;
  /** Per credential role: whether a usable entry is present. */
  roles?: Readonly<Record<string, "present" | "absent" | "does not parse">>;
  /** Set when the credentials entry as a whole is missing or does not parse. */
  credentials?: "absent" | "does not parse";
}

/** A byte store for artifacts, registered under {@link ARTIFACT_STORE_KIND}. */
export interface ArtifactStore extends Extension {
  readonly kind: typeof ARTIFACT_STORE_KIND;
  /** Declares that this store takes bytes directly. Such a store is opened with only a `material`
   *  handle, `(kind) => Promise<string | undefined>`, and never with a broker connection. */
  readonly direct?: true;
  /** The material kinds a direct store reads, in order: each a kind name (lowercase letters, digits,
   *  dots and dashes). They live in a namespace of their own per store, so no kind can reach another
   *  endpoint entry. A direct store without them refuses when the daemon resolves it. */
  readonly materialKinds?: readonly string[];
  /** The storage block size this store writes in: a positive integer of at most
   *  {@link ARTIFACT_STORE_MAX_BLOCK_BYTES}. The daemon checks it once, when it resolves the store. */
  readonly blockBytes: number;
  open(space: string, handles: ArtifactStoreHandles): ArtifactStoreSpace;
  /** Read the material in `handles` and report it, with no network. A store whose material is missing
   *  or broken where the settings come from refuses by naming the field, never a value. Bad credentials
   *  are reported in the result rather than thrown. A store without material omits this. */
  inspect?(space: string, handles: ArtifactStoreHandles): Promise<ArtifactStoreInspection>;
}

/** A material kind name: lowercase letters, digits, dots and dashes, starting with a letter or digit. */
export const ARTIFACT_STORE_MATERIAL_KIND = /^[a-z0-9][a-z0-9.-]*$/;

/** Whether `kinds` is a store's valid material list: at least one kind, each a kind name without
 *  `..`, none repeated. */
export function isArtifactStoreMaterialKinds(kinds: unknown): kinds is readonly string[] {
  return Array.isArray(kinds) && kinds.length > 0 && new Set(kinds).size === kinds.length
    && kinds.every((k) => typeof k === "string" && ARTIFACT_STORE_MATERIAL_KIND.test(k) && !k.includes(".."));
}

/** The digest of a store's material entries, `(kind, bytes)` in the given order, as stored. Every
 *  caller that binds a material and every reader that checks it later uses this one function. Each
 *  part is length-framed, so two different lists never digest the same input. It discloses nothing:
 *  the entries hold high-entropy keys. */
export function artifactMaterialFingerprint(entries: readonly (readonly [kind: string, bytes: string])[]): string {
  const u32 = (n: number): Buffer => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
  const u64 = (n: number): Buffer => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return b; };
  const h = createHash("sha256").update("cotal-artifact-store-material-v2").update(u32(entries.length));
  for (const [kind, bytes] of entries) {
    const k = Buffer.from(kind, "utf8"), v = Buffer.from(bytes, "utf8");
    h.update(u32(k.length)).update(k).update(u64(v.length)).update(v);
  }
  return h.digest("hex");
}

/** Whether `n` is a block size a store may declare. */
export function isArtifactStoreBlockBytes(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n > 0 && n <= ARTIFACT_STORE_MAX_BLOCK_BYTES;
}
