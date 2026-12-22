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
  /** Remove the bytes. Idempotent. `guard` runs as for {@link removeRecord}. A cut between the two
   *  removals leaves bytes that {@link digests} still finds. */
  removeBytes(digest: string, guard: ArtifactStoreGuard): Promise<void>;
  /** Every digest the store holds anything for, committed or not (a blocks-only cut included).
   *  Names only, no bytes. */
  digests(): Promise<string[]>;
  /** Prove this store is reachable with the handles it was opened over, refusing by name. A store that
   *  writes while it proves runs `guard` immediately before each write; the daemon passes the bind's own
   *  still-ours check, so a candidate that lost its lease stops writing. */
  prove(guard?: ArtifactStoreGuard): Promise<void>;
  /** Present on a store that takes bytes directly. The daemon then reaches the bytes only through this
   *  facet, and the digest-keyed methods above refuse. */
  readonly direct?: ArtifactStoreDirect;
  /** Release what {@link prove} opened. The daemon calls it once nothing uses this space any more: for a
   *  candidate that is not installed, for a replaced set after its requests and its sweep pass finished,
   *  and at the endpoint's close. A caller that proves once and keeps nothing calls it too. Idempotent. */
  close?(): void;
}

/** A short-lived link and the exact headers signed into it. A bearer: never logged or stored. */
export interface ArtifactStoreLink { url: string; headers: Record<string, string>; expiresAt: string }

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
  uploadLink(uploadId: string, digest: string, size: number): Promise<ArtifactStoreLink>;
  /** The stage object, or "absent" only when the store proved it absent. Anything ambiguous throws. */
  staged(uploadId: string): Promise<ArtifactStoredObject | "absent">;
  /** The durable copy of (digest, uploadId), or "absent" as for {@link staged}. */
  durable(digest: string, uploadId: string): Promise<ArtifactStoredObject | "absent">;
  /** Copy the stage to its durable key in the store, conditioned on `sourceEtag`, with safe metadata. */
  copy(uploadId: string, digest: string, sourceEtag: string, guard: ArtifactStoreGuard): Promise<void>;
  /** A GET link for one closed range of the durable copy of (digest, uploadId). Signs locally. */
  rangeLink(digest: string, uploadId: string, offset: number, length: number): Promise<ArtifactStoreLink>;
  removeStaged(uploadId: string, guard: ArtifactStoreGuard): Promise<void>;
  removeDurable(digest: string, uploadId: string, guard: ArtifactStoreGuard): Promise<void>;
  /** Names only: stage upload ids and durable (digest, uploadId) pairs, with the store's times. */
  inventory(): Promise<{ staged: ArtifactStoreDated<string>[]; durable: ArtifactStoreDated<{ digest: string; uploadId: string }>[] }>;
  /** Present on a store that takes uploads in parts. */
  readonly parts?: ArtifactStorePartsAt;
}

/** One part of an upload in parts, as the store lists it. */
export interface ArtifactStorePart {
  /** 1 to the store's part count. */
  number: number;
  size: number;
  /** The SHA-256 the store checked for this part, as `sha256:<hex>`, or undefined when it recorded none. */
  sha256?: string;
  /** The store's validator for this part. A completion names it; the daemon never stores it. */
  etag: string;
}

/** One part's length and the SHA-256 the store checked for it, as `sha256:<hex>`. */
export interface ArtifactStorePartCheck { size: number; sha256: string }

/** The object an upload in parts completed into, by the store's own account. */
export interface ArtifactStorePartsObject {
  size: number;
  /** How many parts the completed object holds. */
  parts: number;
  /** The checksum type the store reports: `COMPOSITE` when it checked each part. */
  checksumType?: string;
  /** The length and the SHA-256 the store recorded for each of the object's parts, in part order, or
   *  undefined when the store cannot report them. The daemon checks them against the commit's
   *  `partsDigest` and rebuilds a missing part list row from them. */
  partChecks?: readonly ArtifactStorePartCheck[];
}

/** What a store answers when it starts an upload in parts. */
export interface ArtifactStorePartsStart {
  handle: string;
  /** When the store will end this upload, at this key, if it is still incomplete then, in epoch ms; or
   *  undefined when no rule of the store ends it. */
  endsAtMs?: number;
  /** The store's name for the rule that sets `endsAtMs`. */
  rule?: string;
}

/** A direct store's uploads in parts under one storage generation. Every upload sits at a key of its
 *  own for its upload id, outside the keys of uploads in one request. Every mutating call runs `guard`
 *  immediately before each send. Anything ambiguous throws: a store that did not answer is never read
 *  as an answer. */
export interface ArtifactStorePartsAt {
  /** Start an upload in parts at the key of `uploadId`, with the safe metadata, a SHA-256 check on every
   *  part and no tags. Returns the store's handle for it and the end the store set for it. */
  start(uploadId: string, guard: ArtifactStoreGuard): Promise<ArtifactStorePartsStart>;
  /** A PUT link for part `part` of the upload `handle` names, with the part's SHA-256 and its length
   *  signed in, so the store refuses any other bytes for it. Signs locally. */
  partLink(uploadId: string, handle: string, part: number, sha256: string, length: number): Promise<ArtifactStoreLink>;
  /** The parts the store holds for the upload, in part order, or "absent" when the store holds no such
   *  upload. A store answers "absent" only once a completion or an abort of the upload has taken effect,
   *  so an object read after that answer sees a completion that landed. */
  listParts(uploadId: string, handle: string): Promise<ArtifactStorePart[] | "absent">;
  /** Complete the upload from exactly these parts. "part-changed" when the store refused because a part
   *  is not the one named. Anything else throws, a store that did not answer or holds no such upload
   *  included, because the store may have completed the upload. */
  complete(uploadId: string, handle: string, parts: readonly { number: number; etag: string; sha256: string }[], guard: ArtifactStoreGuard): Promise<"completed" | "part-changed">;
  /** Abort the upload. "absent" once the store holds no such upload; "aborted" when this call ended it. */
  abort(uploadId: string, handle: string, guard: ArtifactStoreGuard): Promise<"aborted" | "absent">;
  /** The completed object at the key of `uploadId`, or "absent" only when the store proved it absent. */
  object(uploadId: string): Promise<ArtifactStorePartsObject | "absent">;
  /** A GET link for one closed range of the completed object. Signs locally. */
  rangeLink(uploadId: string, offset: number, length: number): Promise<ArtifactStoreLink>;
  /** Remove the completed object. Idempotent. */
  remove(uploadId: string, guard: ArtifactStoreGuard): Promise<void>;
  /** Names only: the upload ids of the completed objects under this generation, with the store's times. */
  inventory(): Promise<ArtifactStoreDated<string>[]>;
}

/** The limits a store declares for uploads in parts. */
export interface ArtifactStorePartLimits {
  readonly minPartBytes: number;
  readonly maxPartBytes: number;
  readonly maxParts: number;
  /** The store ends no upload in parts before it has been incomplete this many days, and ends, with no
   *  request from the daemon, every one left incomplete longer: the store's abandon age. */
  readonly abandonAgeDays: number;
  /** Whether the store answers that it holds no such upload only once a completion it accepted for that
   *  upload, if any, is readable at the upload's key. A store that does not is offered no parts, because
   *  the daemon could not tell an ended upload from a completion still landing. */
  readonly absentAfterCompletion: boolean;
}

/** What a direct store can hold, as it declares it. The daemon sets no per-artifact limit of its own on
 *  a store that declares these, and refuses at `put-begin` an artifact past them. */
export interface ArtifactStoreDirectLimits {
  /** The largest artifact one upload request carries. */
  readonly maxSingleBytes: number;
  /** The largest object the store holds. */
  readonly maxObjectBytes: number;
  /** Present on a store that takes uploads in parts. */
  readonly parts?: ArtifactStorePartLimits;
}

/** What the part probe found: a capability, never a refusal. */
export type ArtifactStorePartProbe = { parts: true } | { parts: false; reason: string };

/** The direct facet of a store that takes bytes itself (SPEC 13.23 revision 3). */
export interface ArtifactStoreDirect {
  /** The longest a link stays usable for starting a request, in seconds: at most 300. */
  readonly linkTtlSeconds: number;
  /** Identifies the bound location. Records carry it. */
  readonly configId: string;
  /** What this store can hold. A store that declares nothing holds an artifact of at most the revision 3
   *  limit, 256 MiB, in one request, and takes no uploads in parts. */
  readonly limits?: ArtifactStoreDirectLimits;
  /** The operations under one storage generation, which the daemon allocates. */
  at(generation: string): ArtifactStoreDirectAt;
  /** Run this store's bind-time or daily proof against the bound location. Refuses by name. */
  prove(level: "bind" | "daily", guard: ArtifactStoreGuard): Promise<void>;
  /** The part probe, run after a passing bind or daily proof, apart from it. It checks that the store
   *  takes every request an upload in parts needs, each of which must succeed: a start, a part link that
   *  stores its part, a listing, a completion, a read of the completed object with its per-part record,
   *  an abort and a listing that shows the aborted upload gone. It checks that the store refuses a part
   *  whose bytes do not match the SHA-256 signed into its link, and that a part link cannot write outside
   *  the keys of uploads in parts; a refusal counts only when the store kept nothing and the same request
   *  with the right bytes, or inside those keys, then succeeds. A failed check answers `parts: false` with
   *  the reason; the daemon then offers no uploads in parts. */
  probeParts?(level: "bind" | "daily", guard: ArtifactStoreGuard): Promise<ArtifactStorePartProbe>;
  /** Remove proof objects older than `beforeEpochMs`. Needs no generation. */
  sweepProofs(beforeEpochMs: number, guard: ArtifactStoreGuard): Promise<number>;
}

/** `sha256:<hex>` over, for each part in part order, its length as an 8-byte unsigned big-endian integer
 *  followed by its 32-byte SHA-256. The daemon and every store compute a part list's digest with this
 *  one function. Throws on a length that is not a whole number from 1 to 2^53 - 1 or a malformed SHA-256. */
export function artifactPartsDigest(parts: readonly ArtifactStorePartCheck[]): string {
  const h = createHash("sha256");
  const len = Buffer.alloc(8);
  for (const p of parts) {
    const m = /^sha256:([0-9a-f]{64})$/.exec(p.sha256);
    if (!m) throw new Error("artifactPartsDigest: a part SHA-256 is not sha256:<64 hex>");
    if (!Number.isSafeInteger(p.size) || p.size < 1) throw new Error("artifactPartsDigest: a part length is not a whole number of at least one byte");
    len.writeBigUInt64BE(BigInt(p.size));
    h.update(len);
    h.update(Buffer.from(m[1]!, "hex"));
  }
  return `sha256:${h.digest("hex")}`;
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
