/**
 * Uploads in parts on a direct store (SPEC 13.23.5, revision 4). `put-begin` starts one upload in parts
 * at the store and records the store's handle in the upload row; `put-part` signs one link per part;
 * `put-commit` completes the upload from the store's own record of the parts it holds.
 *
 * With a declared size every part but the last holds the one `partSize` the server picks. With `maxSize`,
 * or neither, the uploader picks each part's length within the store's part range, and `put-part` keeps
 * the sum of the lengths it issued links for under the ceiling.
 *
 * The commit runs in two phases. The first writes nothing: it settles the digest and the size, reads the
 * store's part list and refuses by name, leaving the upload open. The second moves the row to
 * `finalizing` in the same write that takes the row's hold, writes the part list rows of this commit
 * attempt, reads the parts again, completes, reads the completed object and publishes possession as the
 * single-request path does, bound to this object and shared with no other.
 *
 * Who works a `finalizing` row holds it (SPEC 13.23.5 **Holding the row**): the first commit from its
 * move to `finalizing`, a retry or the sweep from a write that takes the row at its revision. Every later
 * write a holder makes to the row is conditioned on the revision it read with its own hold still on the
 * row; only a holder writes a held row, so that is the revision its own last write produced. A holder
 * whose conditioned write fails writes nothing more and answers `unknown`. Only the first commit's holder
 * undoes a commit, and only when no completion it sent can still complete the upload; the undo marks the
 * row `restoring` by such a write before it removes anything, and a `restoring` row is never completed or
 * committed, so no committed object loses its part list. A resume never undoes; it only finishes an undo
 * it finds. A `finalizing` row is never aborted.
 */
import { randomBytes, randomUUID } from "node:crypto";
import {
  ARTIFACT_MAX_PART_LINKS, ARTIFACT_PART_FLOOR_BYTES, ARTIFACT_PARTS_END_MS, artifactPartsDigest, EpEnvelopeError,
  type ArtifactsCheck, type ArtifactsLinkR4, type ArtifactsPutBeginOutputR4, type ArtifactsPutPartInput, type ArtifactsPutPartOutput,
  type ArtifactStoreDirectLimits, type ArtifactStoreGuard, type ArtifactStoreLink, type ArtifactStorePart, type ArtifactStorePartLimits,
  type ArtifactStorePartCheck, type ArtifactStorePartsAt, type ArtifactStorePartsObject, type ArtifactStorePartsStart, type ArtifactsPartsPlan,
} from "@cotal-ai/core";
import type { Caller, WriteGuard } from "./artifact-index.js";
import type { UploadRow } from "./artifact-direct-index.js";
import { currentGeneration, DIRECT, failUpload, publish, type DirectDeps } from "./artifact-direct.js";

type Code = "permission-denied" | "bad-request" | "unavailable" | "failed-precondition" | "not-found" | "resource-exhausted";
const notExecuted = (code: Code, message: string): EpEnvelopeError => new EpEnvelopeError(code, message, undefined, "not-executed");
const unknown = (code: Code, message: string): EpEnvelopeError => new EpEnvelopeError(code, message, undefined, "unknown");

const MIB = 1024 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;

/** How long an upload in parts is staged before its first part link, and past each link's expiry. */
export const PART_STAGE_MS = 15 * 60 * 1000;
/** How long a holder keeps a `finalizing` row when it stopped: longer than any store request it makes. */
export const PART_HOLD_MS = 15 * 60 * 1000;
/** The longest store handle an upload row records. */
export const PART_HANDLE_MAX = 1024;
/** The range a store's abandon age must fall in: at least one day past the end of an open upload in
 *  parts, so the store never ends an upload the daemon still serves, and at most seven days past it. */
export const ABANDON_AGE_DAYS = Object.freeze({ min: ARTIFACT_PARTS_END_MS / DAY_MS + 1, max: ARTIFACT_PARTS_END_MS / DAY_MS + 7 });

/** Whether the daemon offers uploads in parts on the bound store now, as the last part probe found. */
export type PartsCapability = { offered: true } | { offered: false; reason: string };

/** The named refusals of the part path. */
export const PARTS = Object.freeze({
  mustParts: "put-begin: this artifact must be uploaded in parts; nothing was staged",
  declareForOne: "put-begin: the store does not offer uploads in parts now; declare size and digest for an upload in one request",
  pastSingle: "put-begin: the store does not offer uploads in parts now, and this artifact is past its largest single upload",
  commitStarted: "put-part: the commit has started; no part link is issued",
  notOpen: "put-part: the upload is no longer open; begin again",
  refusedLink: "put-part: the store refused the part link",
  digestHeld: "put-commit: an artifact of this digest is already stored; an upload in parts keeps an object of its own and cannot share it; nothing was committed",
  partChanged: "put-commit: a part changed during the commit; nothing was committed",
  partChangedResume: "put-commit: a part changed during the commit; retry later",
  storeEnd: "put-begin: the store would not end this upload at its declared abandon age; nothing was kept",
  undoFailed: "put-commit: the commit could not be undone; retry",
  beingResumed: "put-commit: the commit is being resumed; retry",
  objectMismatch: "put-commit: the stored object does not match the commit",
  endedAtStore: "put-commit: the upload was ended at the store",
  lostHold: "put-commit: another holder took the commit; retry",
  noDigest: "put-commit: no digest was declared",
  noSize: "put-commit: the final size was not declared",
  zero: "put-commit: an artifact holds at least one byte",
});

const iso = (ms: number): string => new Date(ms).toISOString();
const mine = (row: UploadRow, c: Caller): boolean => row.owner === c.owner && row.actor === c.actor && row.uid === c.uid;
const callerOf = (row: UploadRow): Caller => ({ owner: row.owner, actor: row.actor, uid: row.uid });
const heldBy = (row: UploadRow | undefined, holdId: string): row is UploadRow => row?.parts?.hold?.id === holdId;
type Held = { value: UploadRow; revision: number };
type Lock = <T>(digest: string, work: () => Promise<T>) => Promise<T>;

/** A store link with its origin, as revision 4 carries every link. */
export const withOrigin = (link: ArtifactStoreLink): ArtifactsLinkR4 => ({ ...link, origin: new URL(link.url).origin });

/** The part size and part count for a size or ceiling of `declared` bytes (SPEC 13.23.5 **Size and part
 *  size**): the smallest whole number of MiB that is at least the store's smallest part, at least 16 MiB
 *  or the store's largest part when that is smaller, and puts the whole artifact in at most the store's
 *  part count. Undefined when no such part size is at most the store's largest part. */
export function partPlan(declared: number, lim: ArtifactStorePartLimits): { partSize: number; maxParts: number } | undefined {
  const least = Math.max(lim.minPartBytes, Math.min(ARTIFACT_PART_FLOOR_BYTES, lim.maxPartBytes), Math.ceil(declared / lim.maxParts));
  const partSize = Math.ceil(least / MIB) * MIB;
  return partSize <= lim.maxPartBytes ? { partSize, maxParts: Math.ceil(declared / partSize) } : undefined;
}

/** What `put-begin` gets past the single-request path: an upload that does not fit one store request,
 *  or declares no digest or no size. */
export interface PartsBeginArgs { name: string; mediaType: string; size?: number; maxSize?: number; digest?: string; accept?: string[] }

/** `put-begin` answered with `parts`: the store offers parts now and the caller accepts them. With a
 *  declared size the server picks one `partSize`; otherwise part lengths vary under a ceiling: `maxSize`,
 *  or else the smaller of the store's largest object and its part count times its largest part. */
export async function directPutBeginParts(deps: DirectDeps, caller: Caller, args: PartsBeginArgs, lim: ArtifactStoreDirectLimits & { parts: ArtifactStorePartLimits },
  guard: WriteGuard, reply: (what: string) => void, fits: ((v: unknown) => boolean) | undefined): Promise<ArtifactsPutBeginOutputR4> {
  if (deps.proofFailed()) throw notExecuted("unavailable", `put-begin: ${DIRECT.proofFailed}`);
  if (fits === undefined) throw notExecuted("unavailable", "put-begin: this serving connection cannot measure a reply, so no upload is started");
  const lp = lim.parts;
  const most = lp.maxParts * lp.maxPartBytes;
  let shape: { partSize: number; maxParts: number } | { minPartSize: number; maxPartSize: number; maxParts: number; maxSize: number };
  if (args.size !== undefined) {
    const plan = partPlan(args.size, lp);
    if (plan === undefined)
      throw notExecuted("resource-exhausted", `put-begin: ${args.size} bytes does not fit the store's ${lp.maxParts} parts of at most ${lp.maxPartBytes} bytes; nothing was staged`);
    shape = plan;
  } else {
    if (args.maxSize !== undefined && args.maxSize > most)
      throw notExecuted("resource-exhausted", `put-begin: ${args.maxSize} bytes does not fit the store's ${lp.maxParts} parts of at most ${lp.maxPartBytes} bytes; nothing was staged`);
    shape = { minPartSize: lp.minPartBytes, maxPartSize: lp.maxPartBytes, maxParts: lp.maxParts, maxSize: args.maxSize ?? Math.min(lim.maxObjectBytes, most) };
  }

  const uploadId = randomBytes(16).toString("hex");
  const over = deps.charges.charge(uploadId, caller, 0, deps.now());
  if (over !== undefined) throw notExecuted("resource-exhausted", `put-begin: ${over}`);
  let rowSent = false;
  try {
    const generation = (await currentGeneration(deps, guard, true))!;
    const parts = deps.objects.direct.at(generation).parts;
    if (parts === undefined) throw unknown("unavailable", "put-begin: the store has no operations for uploads in parts; an operator must check it");
    const now = deps.now();
    const endsAt = now + ARTIFACT_PARTS_END_MS;
    const row: UploadRow = {
      state: "open", digest: args.digest ?? "", owner: caller.owner, actor: caller.actor, uid: caller.uid, size: args.size ?? 0,
      name: args.name, mediaType: args.mediaType, linkExpiresAt: now, deadline: now + PART_STAGE_MS,
      configId: deps.objects.direct.configId, generation,
      parts: { ...shape, ...("maxSize" in shape ? { issued: 0 } : {}), endsAt, links: [] },
    };
    // The row comes first, so the sweep can end an upload whose start was cut short.
    const created = await deps.index.writeUpload(uploadId, { value: undefined, expect: 0 }, row, (w) => { guard(w); rowSent = true; }, "the upload row");
    if (created === undefined) throw notExecuted("unavailable", "put-begin: the upload id was taken; retry");
    deps.charges.settle(uploadId);
    let started: ArtifactStorePartsStart;
    const startedAt = deps.now();
    try { started = await parts.start(uploadId, guard); }
    catch (e) {
      if (e instanceof EpEnvelopeError) throw e;
      await failUpload(deps, uploadId, guard);
      throw unknown("unavailable", "put-begin: the store could not start the upload in parts; retry");
    }
    const handle = started.handle;
    if (handle.length === 0 || handle.length > PART_HANDLE_MAX) {
      await parts.abort(uploadId, handle, guard).catch(() => undefined);
      await failUpload(deps, uploadId, guard);
      throw unknown("unavailable", "put-begin: the store answered an upload handle the upload row cannot hold, so the upload was aborted; retry");
    }
    // The store's own answer, for this key, that it ends the upload no sooner than its declared age and
    // no more than a day after (SPEC 13.23.5 **The end the store sets for each upload**).
    const age = lim.parts.abandonAgeDays * DAY_MS;
    const ends = started.endsAtMs;
    if (ends === undefined || !Number.isFinite(ends) || ends < startedAt + age || ends > startedAt + age + DAY_MS) {
      await parts.abort(uploadId, handle, guard).catch(() => undefined);
      await failUpload(deps, uploadId, guard);
      deps.withholdParts?.(`the store would end an upload at ${ends === undefined ? "no time" : iso(ends)}, not at its declared abandon age of ${lim.parts.abandonAgeDays} days`);
      throw unknown("unavailable", PARTS.storeEnd);
    }
    const recorded = await deps.index.writeUpload(uploadId, { value: row, revision: created }, { ...row, parts: { ...row.parts!, handle, storeEndsAt: ends } }, guard, "the upload handle");
    if (recorded === undefined) {
      await parts.abort(uploadId, handle, guard).catch(() => undefined);
      throw unknown("unavailable", "put-begin: the upload row changed before its handle was recorded; begin again");
    }
    const times = { expiresAt: iso(row.deadline), endsAt: iso(endsAt) };
    const plan: ArtifactsPartsPlan = "partSize" in shape
      ? { partSize: shape.partSize, maxParts: shape.maxParts, ...times }
      : { minPartSize: shape.minPartSize, maxPartSize: shape.maxPartSize, maxParts: shape.maxParts, ...times };
    const out: ArtifactsPutBeginOutputR4 = { uploadId, parts: plan };
    if (!fits(out)) throw unknown("failed-precondition", `put-begin: ${DIRECT.linkTooBig}`);
    reply("the put-begin reply");
    return out;
  } catch (e) {
    if (!rowSent) deps.charges.release(uploadId);
    throw e;
  }
}

/** Why `part` of `length` bytes is not a part this upload takes, or undefined (SPEC 13.23.5 **The length
 *  of a part**). With a declared size every part has the one length that size gives it. With a ceiling a
 *  part holds at most the store's largest part, and the lengths of every link issued, this one included,
 *  stay within the ceiling, so the store holds at most the size or the ceiling for the upload. The
 *  smallest part is checked at the commit, since a part may be the last. */
function partRefusal(row: UploadRow, part: number, length: number): string | undefined {
  const p = row.parts!;
  if (!Number.isSafeInteger(part) || part < 1) return `put-part: part ${part} is not a part number from 1 to ${p.maxParts}`;
  if (!Number.isSafeInteger(length) || length < 1) return `put-part: a part holds at least one byte, not ${length}`;
  if (p.partSize !== undefined) {
    if (part > p.maxParts) return `put-part: part ${part} is not a part number from 1 to ${p.maxParts}`;
    const n = Math.ceil(row.size / p.partSize);
    const want = part < n ? p.partSize : row.size - (n - 1) * p.partSize;
    if (length !== want) return `put-part: part ${part} of the declared ${row.size} bytes holds ${want} bytes, not ${length}`;
    return undefined;
  }
  if (length > p.maxPartSize!) return `put-part: a part holds at most ${p.maxPartSize} bytes`;
  if (part > p.maxParts) return `put-part: part ${part} is past the store's part count of ${p.maxParts}`;
  if ((p.issued ?? 0) + length > p.maxSize!) return `put-part: this part would take the upload past ${p.maxSize} bytes`;
  return undefined;
}

/** `put-part`: one signed link for one part, admitted only for the lifecycle that began the upload while
 *  it is open. Repeat-safe: a repeat signs a new link for the same part. */
export async function directPutPart(deps: DirectDeps, caller: Caller, args: ArtifactsPutPartInput, guard: WriteGuard,
  reply: (what: string) => void, fits: ((v: unknown) => boolean) | undefined): Promise<ArtifactsPutPartOutput> {
  const absent = `put-part: no upload ${args.uploadId} in parts is staged for you; begin a new one`;
  for (let attempt = 0; attempt < 4; attempt++) {
    const r = await deps.index.upload(args.uploadId);
    const row = r.value;
    if (row === undefined || !mine(row, caller) || row.parts === undefined) throw notExecuted("not-found", absent);
    const p = row.parts;
    if (row.state === "finalizing" || row.state === "publishing" || row.state === "committed") throw notExecuted("failed-precondition", PARTS.commitStarted);
    if (row.state !== "open") throw notExecuted("failed-precondition", PARTS.notOpen);
    if (row.configId !== deps.objects.direct.configId) throw notExecuted("failed-precondition", "put-part: the store changed since this upload began; begin again");
    const now = deps.now();
    if (now >= row.deadline || now >= p.endsAt) throw notExecuted("failed-precondition", "put-part: the upload's deadline passed; begin again");
    if (p.handle === undefined) throw notExecuted("failed-precondition", "put-part: the store never started this upload; begin again");
    const bad = partRefusal(row, args.part, args.length);
    if (bad !== undefined) throw notExecuted("bad-request", bad);
    // While the store's proof of single uploads fails, no new link of any kind is signed.
    if (deps.proofFailed()) throw notExecuted("unavailable", `put-part: ${DIRECT.proofFailed}`);
    if (fits === undefined) throw notExecuted("unavailable", "put-part: this serving connection cannot measure a reply, so no link is sent");
    const live = p.links.filter((t) => t > now);
    if (live.length >= ARTIFACT_MAX_PART_LINKS)
      throw notExecuted("resource-exhausted", `put-part: the upload already holds ${ARTIFACT_MAX_PART_LINKS} part links that have not expired; send those parts first`);
    const parts = deps.objects.direct.at(row.generation).parts;
    if (parts === undefined) throw notExecuted("unavailable", PARTS.refusedLink);
    let link: ArtifactStoreLink;
    try { link = await parts.partLink(args.uploadId, p.handle, args.part, args.sha256, args.length); }
    catch { throw notExecuted("unavailable", PARTS.refusedLink); }
    const exp = Date.parse(link.expiresAt);
    if (!Number.isFinite(exp)) throw notExecuted("unavailable", PARTS.refusedLink);
    // The deadline moves before the link leaves, so the sweep never aborts an upload a live link serves.
    // The same write adds the link's length to the issued total, conditioned on the revision read above:
    // a write that loses to another reads the row again and checks again, so no two links pass the
    // ceiling together.
    const next: UploadRow = {
      ...row, linkExpiresAt: Math.max(row.linkExpiresAt, exp), deadline: Math.min(p.endsAt, Math.max(row.deadline, exp + PART_STAGE_MS)),
      parts: { ...p, links: [...live, exp], ...(p.issued !== undefined ? { issued: p.issued + args.length } : {}) },
    };
    await deps.hold?.("part-checked");
    if ((await deps.index.writeUpload(args.uploadId, r, next, guard, "the part link's deadline")) === undefined) continue;
    const out: ArtifactsPutPartOutput = { upload: withOrigin(link) };
    if (!fits(out)) throw unknown("failed-precondition", `put-part: ${DIRECT.linkTooBig}`);
    reply("the put-part reply");
    return out;
  }
  throw notExecuted("unavailable", "put-part: the upload kept changing underneath this request; retry");
}

/** The store's list checked as step 2 of **Completion** requires: parts 1 to n with no gap, every part
 *  with a SHA-256 the store checked, the lengths of **Size and part size**, and the total `size`. With a
 *  declared size, n is the count that size and `partSize` give, every part but the last holds `partSize`
 *  and a missing part is named before the total. Without one, n is the highest part number listed, every
 *  part below n holds the store's smallest to largest part, and part n 1 byte to the largest. The lengths
 *  are read from the store's record; the store is never relied on to refuse a short part. */
function checkListed(listed: readonly ArtifactStorePart[], size: number, p: NonNullable<UploadRow["parts"]>): string | { parts: ArtifactStorePart[]; checks: ArtifactStorePartCheck[] } {
  const byNumber = new Map<number, ArtifactStorePart>();
  for (const q of listed) {
    if (byNumber.has(q.number)) return `put-commit: the store listed part ${q.number} twice`;
    byNumber.set(q.number, q);
  }
  const fixed = p.partSize;
  const n = fixed !== undefined ? Math.ceil(size / fixed) : Math.max(0, ...byNumber.keys());
  for (let i = 1; i <= Math.max(n, 1); i++) if (!byNumber.has(i)) return `put-commit: part ${i} is missing`;
  for (const q of listed) if (q.number < 1 || q.number > n) return `put-commit: part ${q.number} is past the last part of the declared ${size} bytes`;
  if (n > p.maxParts) return `put-commit: part ${n} is past the store's part count of ${p.maxParts}`;
  const parts: ArtifactStorePart[] = [];
  const checks: ArtifactStorePartCheck[] = [];
  let total = 0;
  for (let i = 1; i <= n; i++) {
    const q = byNumber.get(i)!;
    if (fixed !== undefined) {
      if (i < n ? q.size !== fixed : q.size < 1 || q.size > fixed) return `put-commit: part ${i} holds ${q.size} bytes, not ${fixed}`;
    } else {
      if (q.size > p.maxPartSize!) return `put-commit: part ${i} holds ${q.size} bytes, past the store's largest part of ${p.maxPartSize}`;
      if (i < n && q.size < p.minPartSize!) return `put-commit: part ${i} holds ${q.size} bytes, below the store's smallest part of ${p.minPartSize}`;
      if (q.size < 1) return `put-commit: part ${i} holds no bytes`;
    }
    if (q.sha256 === undefined) return `put-commit: the store recorded no SHA-256 for part ${i}`;
    parts.push(q);
    checks.push({ size: q.size, sha256: q.sha256 });
    total += q.size;
  }
  if (total !== size) return `put-commit: the parts hold ${total} bytes, not the declared ${size}`;
  return { parts, checks };
}

/** `partsDigest` of what the store listed, or undefined when a value does not parse. */
const digestOf = (checks: readonly ArtifactStorePartCheck[]): string | undefined => {
  try { return artifactPartsDigest(checks); } catch { return undefined; }
};

/** The object at the upload's key names the size and the part count of the commit, carries a per-part
 *  check, and the lengths and SHA-256 values the store recorded for its parts give the commit's
 *  `partsDigest`, which the attempt's part list rows give too. No checksum of the object is ever taken as
 *  a check of the artifact's digest. */
function objectMatches(o: ArtifactStorePartsObject, fin: NonNullable<NonNullable<UploadRow["parts"]>["final"]>): o is ArtifactStorePartsObject & { partChecks: readonly ArtifactStorePartCheck[] } {
  if (o.size !== fin.size || o.parts !== fin.count || o.checksumType !== "COMPOSITE" || o.partChecks?.length !== fin.count) return false;
  return digestOf(o.partChecks) === fin.partsDigest;
}

/** What a commit in parts answers: the receipt and how the store checked the bytes. */
export interface PartsReceipt { digest: string; size: number; check: ArtifactsCheck }

/** The receipt of a committed row of an upload in parts. */
export function partsReceipt(row: UploadRow): PartsReceipt {
  const p = row.parts!, fin = p.final!;
  return { ...row.receipt!, check: { kind: "parts", ...(p.partSize !== undefined ? { partSize: p.partSize } : {}), parts: fin.count, partsDigest: fin.partsDigest } };
}

const partsOf = (deps: Pick<DirectDeps, "objects">, row: UploadRow): ArtifactStorePartsAt => {
  const parts = deps.objects.direct.at(row.generation).parts;
  if (parts === undefined) throw unknown("unavailable", "put-commit: the store has no operations for uploads in parts; an operator must check it");
  return parts;
};

/** The deps the commit, the resume and the sweep share. */
export type PartsDeps = Pick<DirectDeps, "objects" | "index" | "charges" | "now" | "hold">;

/** `put-commit` on an upload in parts. A `finalizing` or `publishing` row is resumed, never started again. */
export async function directCommitParts(deps: PartsDeps, caller: Caller, uploadId: string, args: { digest?: string; size?: number }, guard: WriteGuard, lock: Lock): Promise<PartsReceipt> {
  const r = await deps.index.upload(uploadId);
  const row = r.value;
  if (row === undefined || !mine(row, caller) || row.parts === undefined) throw notExecuted("not-found", `put-commit: no upload ${uploadId} is staged for you; begin a new one`);
  if (row.state === "committed") return partsReceipt(row);
  if (row.state === "failed") throw notExecuted("failed-precondition", DIRECT.noLonger);
  if (row.state !== "open") return resumeParts(deps, uploadId, guard, lock);
  const p = row.parts;
  const now = deps.now();
  if (now >= row.deadline || now >= p.endsAt) throw notExecuted("failed-precondition", DIRECT.noLonger);
  if (p.handle === undefined) throw notExecuted("failed-precondition", "put-commit: the store never started this upload; begin again");

  // Phase 1 writes nothing. Step 1: the digest and the size, each declared at one end or at both alike.
  if (row.digest !== "" && args.digest !== undefined && args.digest !== row.digest)
    throw notExecuted("failed-precondition", `put-commit: the digest ${args.digest} is not the ${row.digest} declared at put-begin; nothing was committed`);
  const digest = row.digest !== "" ? row.digest : args.digest;
  if (digest === undefined) throw notExecuted("failed-precondition", PARTS.noDigest);
  const begun = p.maxSize === undefined ? row.size : undefined;
  if (begun !== undefined && args.size !== undefined && args.size !== begun)
    throw notExecuted("failed-precondition", `put-commit: the size ${args.size} is not the ${begun} declared at put-begin; nothing was committed`);
  const size = begun ?? args.size;
  if (size === undefined) throw notExecuted("failed-precondition", PARTS.noSize);
  if (size < 1) throw notExecuted("bad-request", PARTS.zero);
  if (p.maxSize !== undefined && size > p.maxSize)
    throw notExecuted("failed-precondition", `put-commit: the size ${size} is past the upload's ${p.maxSize}-byte ceiling; nothing was committed`);
  // An object stored in parts is its uploader's own: it never shares the object a digest already names.
  if ((await deps.index.pointer(digest)).value !== undefined) throw notExecuted("failed-precondition", PARTS.digestHeld);
  // Step 2: the store's record of the parts it holds.
  const parts = partsOf(deps, row);
  let listed: ArtifactStorePart[] | "absent";
  try { listed = await parts.listParts(uploadId, p.handle); }
  catch { throw notExecuted("unavailable", DIRECT.noAnswer); }
  if (listed === "absent") throw notExecuted("failed-precondition", "put-commit: the store holds no such upload; begin again");
  const checked = checkListed(listed, size, p);
  if (typeof checked === "string") throw notExecuted("failed-precondition", `${checked}; nothing was committed`);
  const partsDigest = digestOf(checked.checks);
  if (partsDigest === undefined) throw notExecuted("failed-precondition", "put-commit: the store recorded a part SHA-256 that does not parse; nothing was committed");

  // Phase 2. Step 3: `finalizing`, what the first phase read, and the row's hold, in one write.
  const holdId = randomUUID();
  const fin: UploadRow = {
    ...row, state: "finalizing",
    parts: {
      ...p, final: { digest, size, count: checked.checks.length, partsDigest },
      attempt: randomBytes(16).toString("hex"), hold: { id: holdId, until: now + PART_HOLD_MS },
    },
  };
  const revision = await deps.index.writeUpload(uploadId, r, fin, guard, "the finalizing claim");
  if (revision === undefined) throw notExecuted("unavailable", "put-commit: the upload changed during the commit's first phase; retry");
  await deps.hold?.("parts-finalizing");
  return completeHeld(deps, uploadId, { value: fin, revision }, holdId, guard, lock, undefined, false);
}

/** Answer `err` after releasing the hold, by a write conditioned on the row still carrying it. A release
 *  that loses writes nothing more: the hold lapses. */
async function releaseThen(deps: PartsDeps, uploadId: string, holdId: string, guard: WriteGuard, err: EpEnvelopeError): Promise<never> {
  try {
    const r = await deps.index.upload(uploadId);
    if (heldBy(r.value, holdId)) {
      const { hold: _hold, ...rest } = r.value.parts!;
      await deps.index.writeUpload(uploadId, r, { ...r.value, parts: rest }, guard, "the hold release");
    }
  } catch (e) {
    if (e instanceof EpEnvelopeError) throw e;
  }
  throw err;
}

/** Steps 4 and 5 for a held `finalizing` row: the part list rows, the second read, the completion and
 *  the publication. `listed` is a read the caller already made after taking the hold. `resumed` is a
 *  holder that took the row by resuming: it cannot know what completions earlier holders sent, so it
 *  never undoes, and refuses `unknown` where the first commit would undo. */
async function completeHeld(deps: PartsDeps, uploadId: string, held: Held, holdId: string, guard: WriteGuard, lock: Lock,
  listed: ArtifactStorePart[] | undefined, resumed: boolean): Promise<PartsReceipt> {
  const row = held.value, p = row.parts!, fin = p.final!;
  const parts = partsOf(deps, row);
  let again: ArtifactStorePart[] | "absent";
  if (listed !== undefined) again = listed;
  else {
    try { again = await parts.listParts(uploadId, p.handle!); }
    catch { return releaseThen(deps, uploadId, holdId, guard, unknown("unavailable", DIRECT.noAnswer)); }
  }
  if (again === "absent") return endedOrLanded(deps, uploadId, held, holdId, guard, lock);
  // Step 4: the store must still hold exactly the parts the first phase read. A stop before or partway
  // through the part list is repaired here: a missing row is written from this read only when the read's
  // digest is the one step 3 recorded.
  const checked = checkListed(again, fin.size, p);
  if (typeof checked === "string" || digestOf(checked.checks) !== fin.partsDigest) {
    if (resumed) return releaseThen(deps, uploadId, holdId, guard, unknown("failed-precondition", PARTS.partChangedResume));
    return restore(deps, uploadId, held, holdId, guard);
  }
  if (!heldBy((await deps.index.upload(uploadId)).value, holdId)) throw unknown("unavailable", PARTS.lostHold);
  // A row of this attempt that holds other values is a fault, kept for an operator.
  if (!(await deps.index.writePartList(uploadId, p.attempt!, checked.checks, guard)))
    return releaseThen(deps, uploadId, holdId, guard, unknown("failed-precondition", PARTS.objectMismatch));
  await deps.hold?.("parts-listed");
  // The hold bound is longer than any store request, so a holder that still holds the row here completes
  // before another can take it.
  if (!heldBy((await deps.index.upload(uploadId)).value, holdId)) throw unknown("unavailable", PARTS.lostHold);
  let answer: "completed" | "part-changed";
  try { answer = await parts.complete(uploadId, p.handle!, checked.parts.map((q) => ({ number: q.number, etag: q.etag, sha256: q.sha256! })), guard); }
  catch (e) {
    if (e instanceof EpEnvelopeError) throw e;
    await deps.hold?.("parts-completed");
    // No answer, no such upload, or an error after accepting: the store may have completed it.
    return releaseThen(deps, uploadId, holdId, guard, unknown("unavailable", DIRECT.noAnswer));
  }
  await deps.hold?.("parts-completed");
  // The store refused the completion: none this holder sent can complete the upload, so the first commit
  // undoes. A resume cannot know what its predecessors sent, and does not.
  if (answer === "part-changed") {
    if (resumed) return releaseThen(deps, uploadId, holdId, guard, unknown("failed-precondition", PARTS.partChangedResume));
    return restore(deps, uploadId, held, holdId, guard);
  }
  return publishHeld(deps, uploadId, holdId, guard, lock);
}

/** The store holds no such upload any more: read the object at its key once more, since a completion may
 *  still have been landing at the first read. Only an object still absent ends the row `failed`. */
async function endedOrLanded(deps: PartsDeps, uploadId: string, held: Held, holdId: string, guard: WriteGuard, lock: Lock): Promise<PartsReceipt> {
  const row = held.value, p = row.parts!;
  let obj: ArtifactStorePartsObject | "absent";
  try { obj = await partsOf(deps, row).object(uploadId); }
  catch { return releaseThen(deps, uploadId, holdId, guard, unknown("unavailable", DIRECT.noAnswer)); }
  if (obj !== "absent") return publishHeld(deps, uploadId, holdId, guard, lock);
  // The store answers that it holds no such upload only once a completion it accepted is readable at the
  // key, so an object still absent means the upload ended without one.
  const ended: UploadRow = { ...row, state: "failed", endedAt: deps.now(), parts: { ...p, hold: undefined } };
  if ((await deps.index.writeUpload(uploadId, held, ended, guard, "the upload ended at the store")) === undefined) throw unknown("unavailable", PARTS.lostHold);
  deps.charges.release(uploadId);
  // The row is terminal and no object exists, so its part list describes nothing.
  await deps.index.removePartList(uploadId, p.attempt!, p.final!.count, guard).catch(() => undefined);
  throw unknown("failed-precondition", PARTS.endedAtStore);
}

/** Undo a commit whose parts changed: a conditioned move to `restoring` first, then the removal of this
 *  attempt's part list rows, then the conditioned move back to `open`. */
async function restore(deps: PartsDeps, uploadId: string, held: Held, holdId: string, guard: WriteGuard): Promise<never> {
  const row = held.value;
  if (!heldBy(row, holdId)) throw unknown("unavailable", PARTS.lostHold);
  const marked: UploadRow = { ...row, parts: { ...row.parts!, restoring: true } };
  const revision = await deps.index.writeUpload(uploadId, held, marked, guard, "the restore claim");
  if (revision === undefined) throw unknown("unavailable", PARTS.lostHold);
  await deps.hold?.("parts-restoring");
  return finishRestore(deps, uploadId, { value: marked, revision }, guard);
}

/** Finish a restore from a row marked `restoring` that this caller holds. The only refusal of the second
 *  phase that says `not-executed`: every write of the commit is undone before it answers. */
async function finishRestore(deps: PartsDeps, uploadId: string, held: Held, guard: WriteGuard): Promise<never> {
  const p = held.value.parts!;
  if (p.attempt !== undefined && p.final !== undefined) await deps.index.removePartList(uploadId, p.attempt, p.final.count, guard);
  const { final: _final, attempt: _attempt, hold: _hold, restoring: _restoring, ...rest } = p;
  const open: UploadRow = { ...held.value, state: "open", parts: rest };
  if ((await deps.index.writeUpload(uploadId, held, open, guard, "the restore")) === undefined) throw unknown("unavailable", PARTS.undoFailed);
  throw notExecuted("failed-precondition", PARTS.partChanged);
}

/** Step 5 for a held row: the completed object must match the commit, and each part list row of the
 *  commit attempt that is missing is written from the store's record of the object's parts; then the row
 *  moves to `publishing`, conditioned on the hold, and only then does publication write possession, bound
 *  to this object. */
async function publishHeld(deps: PartsDeps, uploadId: string, holdId: string, guard: WriteGuard, lock: Lock): Promise<PartsReceipt> {
  const r = await deps.index.upload(uploadId);
  const row = r.value;
  if (!heldBy(row, holdId)) throw unknown("unavailable", PARTS.lostHold);
  const fin = row.parts!.final!;
  if (row.state === "finalizing") {
    let obj: ArtifactStorePartsObject | "absent";
    try { obj = await partsOf(deps, row).object(uploadId); }
    catch { return releaseThen(deps, uploadId, holdId, guard, unknown("unavailable", DIRECT.noAnswer)); }
    if (obj === "absent") return releaseThen(deps, uploadId, holdId, guard, unknown("unavailable", DIRECT.noAnswer));
    if (!objectMatches(obj, fin)) return releaseThen(deps, uploadId, holdId, guard, unknown("failed-precondition", PARTS.objectMismatch));
    if (!heldBy((await deps.index.upload(uploadId)).value, holdId)) throw unknown("unavailable", PARTS.lostHold);
    if (!(await deps.index.writePartList(uploadId, row.parts!.attempt!, obj.partChecks, guard)))
      return releaseThen(deps, uploadId, holdId, guard, unknown("failed-precondition", PARTS.objectMismatch));
  }
  return lock(fin.digest, async () => {
    // The digest's pending marker first, so the sweep never reclaims the pointer before its rows exist.
    await deps.index.markPending(fin.digest, uploadId, guard);
    const r2 = await deps.index.upload(uploadId);
    const row2 = r2.value;
    if (!heldBy(row2, holdId)) throw unknown("unavailable", PARTS.lostHold);
    if (row2.state === "finalizing") {
      const pub: UploadRow = {
        ...row2, state: "publishing", digest: fin.digest, size: fin.size, publishingSince: deps.now(),
        verified: { etag: fin.partsDigest, size: fin.size, reservationId: randomUUID() },
      };
      if ((await deps.index.writeUpload(uploadId, r2, pub, guard, "the publishing intent")) === undefined) throw unknown("unavailable", PARTS.lostHold);
    } else if (row2.state !== "publishing") throw unknown("unavailable", PARTS.lostHold);
    const outcome = await publish(deps, callerOf(row2), uploadId, guard, holdId);
    if (outcome.kind === "committed") {
      const done = (await deps.index.upload(uploadId)).value;
      if (done?.state !== "committed" || done.parts?.final === undefined) throw unknown("unavailable", DIRECT.noAnswer);
      return partsReceipt(done);
    }
    if (outcome.kind === "aborted") throw unknown("failed-precondition", outcome.message ?? DIRECT.removed);
    return releaseThen(deps, uploadId, holdId, guard, unknown("unavailable", outcome.message));
  });
}

/** Resume a `finalizing` or `publishing` upload in parts: a retried commit or the sweep. It first takes
 *  the row by a write conditioned on its revision, and refuses, writing nothing, while another holds it. */
export async function resumeParts(deps: PartsDeps, uploadId: string, guard: WriteGuard, lock: Lock): Promise<PartsReceipt> {
  const r = await deps.index.upload(uploadId);
  const row = r.value;
  if (row === undefined || row.parts === undefined) throw notExecuted("not-found", `put-commit: no upload ${uploadId} is staged for you; begin a new one`);
  if (row.state === "committed") return partsReceipt(row);
  if (row.state !== "finalizing" && row.state !== "publishing") throw notExecuted("failed-precondition", DIRECT.noLonger);
  const p = row.parts;
  const now = deps.now();
  if (p.hold !== undefined && p.hold.until > now) throw unknown("unavailable", PARTS.beingResumed);
  const holdId = randomUUID();
  const taken: UploadRow = { ...row, parts: { ...p, hold: { id: holdId, until: now + PART_HOLD_MS } } };
  const revision = await deps.index.writeUpload(uploadId, r, taken, guard, "the resume's hold");
  if (revision === undefined) throw unknown("unavailable", PARTS.beingResumed);
  const held: Held = { value: taken, revision };
  // A resume may only finish a restore; it never completes or commits a row marked `restoring`.
  if (p.restoring === true) return finishRestore(deps, uploadId, held, guard);
  if (row.state === "publishing") return publishHeld(deps, uploadId, holdId, guard, lock);
  // What the store holds at the upload's key decides, whatever the store answered before.
  const parts = partsOf(deps, row);
  let obj: ArtifactStorePartsObject | "absent";
  try { obj = await parts.object(uploadId); }
  catch { return releaseThen(deps, uploadId, holdId, guard, unknown("unavailable", DIRECT.noAnswer)); }
  if (obj !== "absent") return publishHeld(deps, uploadId, holdId, guard, lock);
  let listed: ArtifactStorePart[] | "absent";
  try { listed = await parts.listParts(uploadId, p.handle!); }
  catch { return releaseThen(deps, uploadId, holdId, guard, unknown("unavailable", DIRECT.noAnswer)); }
  if (listed === "absent") return endedOrLanded(deps, uploadId, held, holdId, guard, lock);
  return completeHeld(deps, uploadId, held, holdId, guard, lock, listed, true);
}

/** Abort, by the handle the row records, a row ended while the store may still hold its upload, until
 *  the store answers that it holds no such upload. */
async function abortPending(deps: PartsDeps, uploadId: string, guard: WriteGuard): Promise<boolean> {
  const r = await deps.index.upload(uploadId);
  const row = r.value;
  if (row?.parts?.abortPending !== true || row.parts.handle === undefined) return false;
  const parts = partsOf(deps, row);
  for (let attempt = 0; attempt < 2; attempt++) {
    let answer: "aborted" | "absent";
    try { answer = await parts.abort(uploadId, row.parts.handle, guard); }
    catch (e) { if (e instanceof EpEnvelopeError) throw e; return false; }
    if (answer === "absent") {
      await deps.index.writeUpload(uploadId, r, { ...row, parts: { ...row.parts, abortPending: false } }, guard, "the abort's end");
      return true;
    }
  }
  return false;
}

/** One sweep pass over one row of an upload in parts. An `open` row past its deadline or its end, once
 *  15 minutes have passed since its last part link expired, is ended and then aborted at the store; a
 *  row with no handle ends with no store request, and the store's abandon age ends any upload it started.
 *  A `finalizing` or `publishing` row whose hold was released or has lapsed is resumed and never aborted. */
export async function sweepPartsRow(deps: PartsDeps, uploadId: string, guard: WriteGuard, lock: Lock, log: (line: string) => void): Promise<"ended" | "aborted" | "resumed" | undefined> {
  const r = await deps.index.upload(uploadId);
  const row = r.value;
  if (row?.parts === undefined) return undefined;
  const p = row.parts;
  const now = deps.now();
  if (row.state === "open") {
    if (now < row.deadline && now < p.endsAt) return undefined;
    if (now < row.linkExpiresAt + PART_STAGE_MS) return undefined;
    const ended: UploadRow = { ...row, state: "failed", endedAt: now, parts: { ...p, abortPending: p.handle !== undefined } };
    if ((await deps.index.writeUpload(uploadId, r, ended, guard, "ending the upload in parts")) === undefined) return undefined;
    deps.charges.release(uploadId);
    if (p.handle !== undefined) await abortPending(deps, uploadId, guard);
    return "ended";
  }
  if (row.state === "failed" && p.abortPending === true) return (await abortPending(deps, uploadId, guard)) ? "aborted" : undefined;
  if ((row.state === "finalizing" || row.state === "publishing") && (p.hold === undefined || p.hold.until <= now)) {
    try { await resumeParts(deps, uploadId, guard, lock); }
    catch (e) {
      if (!(e instanceof EpEnvelopeError)) throw e;
      if (e.message === PARTS.objectMismatch) log(`! artifacts: upload ${uploadId} in parts is held for an operator: ${e.message}`);
    }
    return "resumed";
  }
  return undefined;
}

/** Remove the completed object of a pointer stored in parts, then its part list rows. */
export async function removePartsObject(deps: Pick<DirectDeps, "objects" | "index">, generation: string, uploadId: string,
  parts: { attempt: string; count: number }, guard: ArtifactStoreGuard): Promise<void> {
  const at = deps.objects.direct.at(generation).parts;
  if (at === undefined) throw new Error("artifacts: the store has no operations for uploads in parts; an operator must check it");
  await at.remove(uploadId, guard);
  await deps.index.removePartList(uploadId, parts.attempt, parts.count, guard);
}
