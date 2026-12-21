/**
 * The `artifacts` direct path (SPEC 13.23, revisions 3 and 4). On a
 * store that takes bytes itself, the daemon decides and signs, and the bytes go between the client and
 * the store: `put-begin` returns an upload link, `put-commit` verifies the store's own SHA-256 and
 * publishes, and each `fetch-chunk` returns a link for one range. An upload past one store request goes
 * in parts (`artifact-direct-parts.ts`). The store's declared limits bound an artifact's size; the daemon
 * adds none of its own.
 *
 * Cross-holder exclusion is CAS on exact keys (`artifact-direct-index.ts`), never the in-process digest
 * lock, which only orders retries inside one daemon. Every link is a bearer: it rides only in the
 * reply, and is never logged, stored or put in an error.
 */
import { randomBytes, randomUUID } from "node:crypto";
import {
  ARTIFACT_LINK_MAX_TTL_SECONDS, ARTIFACT_MAX_BYTES, ARTIFACT_RANGE_MAX, ARTIFACT_RESERVATION_TTL_MS, ARTIFACT_STAGE_TTL_MS, ARTIFACTS_ACCEPT_LINK, ARTIFACTS_ACCEPT_PARTS,
  EpEnvelopeError, type ArtifactsPutBeginOutput, type ArtifactsPutBeginOutputR4, type ArtifactsPutCommitOutput, type ArtifactStoreDirect, type ArtifactStoreDirectAt,
  type ArtifactStoreRecord, type ArtifactStoreSpace, type ArtifactStoredObject,
} from "@cotal-ai/core";
import type { Caller, WriteGuard } from "./artifact-index.js";
import { DirectIndex, outranks, type DirectPossession, type DirectReservation, type PointerParts, type PointerRow, type Read, type UploadRow } from "./artifact-direct-index.js";
import { DirectCharges } from "./artifact-direct-charges.js";
import { directLimits } from "./artifact-direct-objects.js";
import { directCommitParts, directPutBeginParts, PARTS, withOrigin, type PartsCapability, type PartsReceipt } from "./artifact-direct-parts.js";

type Code = "permission-denied" | "bad-request" | "unavailable" | "failed-precondition" | "not-found" | "resource-exhausted";
const notExecuted = (code: Code, message: string): EpEnvelopeError => new EpEnvelopeError(code, message, undefined, "not-executed");
const unknown = (code: Code, message: string): EpEnvelopeError => new EpEnvelopeError(code, message, undefined, "unknown");

/** How long past `linkExpiresAt` a request that started in time may still land. */
export const LATE_ARRIVAL_MS = 5 * 60 * 1000;

/** Whether an upload's stage may be deleted at `now`. While its link can still start a request, the
 *  stage stays: `if-none-match: *` refuses a second use only while the key exists, so deleting it early
 *  would let the same link store the bytes again. The stray pass removes it once the link is spent. */
export const stageRemovable = (row: Pick<UploadRow, "linkExpiresAt">, now: number): boolean => now >= row.linkExpiresAt + LATE_ARRIVAL_MS;
/** How long past `deadline` an `open` or `finalizing` row is left before the sweep fails it. */
export const RECOVERY_WINDOW_MS = 60 * 60 * 1000;
/** How old a `publishing` row is before the reconciler resumes it. */
export const RECONCILE_AFTER_MS = 10 * 60 * 1000;
/** How long a terminal row answers a retried commit. */
export const RECEIPT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** The named refusals (SPEC 13.23 revision 3). */
export const DIRECT = Object.freeze({
  needsLinkPut: "put-begin: this space's store needs a client that uploads directly; nothing was staged",
  noChunks: "put-chunk: this space's store takes uploads directly; nothing was staged",
  needsLinkFetch: "fetch-chunk: this space's store needs a client that downloads directly",
  notArrived: "put-commit: the upload has not arrived at the store; send it, then commit again",
  linkExpired: "put-commit: the upload link expired before the bytes arrived; begin again",
  noAnswer: "put-commit: the store did not answer; retry",
  laterPending: "put-commit: a later upload of the same bytes by you is still being committed; retry",
  noLonger: "put-commit: the upload is no longer open; begin again",
  storeChanged: "put-commit: the store changed since this upload began; begin again",
  notDeclared: "put-commit: the store does not hold the declared bytes",
  noSha: "put-commit: the store recorded no SHA-256 for the upload",
  notFullObject: "put-commit: the store did not record a full-object SHA-256 for the upload",
  copyBad: "put-commit: the store's copy does not hold the declared bytes",
  removing: "put-commit: the artifact is being removed; retry",
  removed: "put-commit: the artifact was removed while it was being committed; begin again",
  unfinished: "put-commit: the upload could not be finished; begin again",
  proofFailed: "the artifact store failed its last proof; an operator must check it",
  linkTooBig: "the link reply does not fit the broker's message limit",
});

const SAFE = { contentType: "application/octet-stream", contentDisposition: "attachment", cacheControl: "private, no-store" } as const;

/** What the direct handlers need from the endpoint. */
export interface DirectDeps {
  objects: ArtifactStoreSpace & { direct: ArtifactStoreDirect };
  index: DirectIndex;
  charges: DirectCharges;
  /** Whether the last daily proof failed: new links are refused while it does. */
  proofFailed: () => boolean;
  /** Whether the last part probe of the bound store passed; absent means uploads in parts are not offered. */
  partsOffered?: () => PartsCapability;
  /** Withhold uploads in parts from new `put-begin` calls until the store's next part probe passes. */
  withholdParts?: (reason: string) => void;
  now: () => number;
  /** Ordered test barriers inside the real direct path. Absent in a running daemon. */
  hold?: (point: DirectHoldPoint) => Promise<void>;
}

/** Where a test may hold the direct path. */
export type DirectHoldPoint = "after-marker" | "after-finalizing" | "after-copy" | "after-pointer" | "after-stamp" | "after-reservation" | "after-rows" | "before-receipt"
  | "part-checked" | "parts-finalizing" | "parts-listed" | "parts-completed" | "parts-restoring";

/** The generation the space's keys live under, allocating one on the first write that needs it. */
export async function currentGeneration(deps: Pick<DirectDeps, "index" | "objects">, guard: WriteGuard, allocate: boolean): Promise<string | undefined> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const r = await deps.index.generation();
    if (r.value !== undefined) {
      if (r.value.configId !== deps.objects.direct.configId)
        throw notExecuted("failed-precondition", `artifacts: this space's artifacts are in another store (${r.value.configId.slice(0, 12)}); put that store back, or clean the space's store`);
      return r.value.generation;
    }
    if (!allocate) return undefined;
    const row = { generation: randomBytes(8).toString("hex"), configId: deps.objects.direct.configId };
    if ((await deps.index.writeGeneration(r, row, guard)) !== undefined) return row.generation;
  }
  throw notExecuted("unavailable", "artifacts: the storage generation kept changing; retry");
}

const sha256Ok = (o: ArtifactStoredObject, digest: string, size: number): string | undefined => {
  if (o.size !== size) return `put-commit: the store holds ${o.size} bytes, not the declared ${size}`;
  if (o.sha256 === undefined) return DIRECT.noSha;
  if (o.checksumType !== "FULL_OBJECT") return DIRECT.notFullObject;
  if (o.sha256 !== digest) return DIRECT.notDeclared;
  return undefined;
};

const safeCopy = (o: ArtifactStoredObject, digest: string, size: number): boolean =>
  sha256Ok(o, digest, size) === undefined && o.contentType === SAFE.contentType && o.contentDisposition === SAFE.contentDisposition
  && o.cacheControl === SAFE.cacheControl && o.contentEncoding === undefined && o.tagCount === 0;

/** `put-begin` on a direct store, after the caller fence. The store's declared limits bound the size; no
 *  per-artifact limit of the daemon's and no staged-bytes bound applies, since nothing is staged in the
 *  daemon. At revision 4 the first row of SPEC 13.23.5 **Begin and commit, every case** that matches
 *  answers; revision 3 offers no upload in parts. `revision` 4 adds `origin` to a link. */
export async function directPutBegin(deps: DirectDeps, caller: Caller,
  args: { name: string; mediaType: string; size?: number; maxSize?: number; digest?: string; accept?: string[] },
  guard: WriteGuard, reply: (what: string) => void, fits: ((v: unknown) => boolean) | undefined, revision: 3 | 4 = 3): Promise<ArtifactsPutBeginOutput | ArtifactsPutBeginOutputR4> {
  if (args.size !== undefined && args.maxSize !== undefined) throw notExecuted("bad-request", "put-begin: declare size or maxSize, not both; nothing was staged");
  if (args.size === 0 || args.maxSize === 0) throw notExecuted("bad-request", "put-begin: an artifact holds at least one byte; nothing was staged");
  const lim = directLimits(deps.objects.direct);
  const declared = args.size ?? args.maxSize;
  if (declared !== undefined && declared > lim.maxObjectBytes)
    throw notExecuted("resource-exhausted", lim.declared
      ? `put-begin: ${declared} bytes is past the store's largest object of ${lim.maxObjectBytes} bytes; nothing was staged`
      : `put-begin: ${declared} bytes is over the ${ARTIFACT_MAX_BYTES}-byte artifact limit; nothing was staged`);
  // A store that takes no uploads in parts cannot hold more than one request carries.
  if (declared !== undefined && declared > lim.maxSingleBytes && (lim.parts === undefined || revision === 3))
    throw notExecuted("resource-exhausted", `put-begin: ${declared} bytes is past the store's largest single upload of ${lim.maxSingleBytes} bytes${lim.parts === undefined ? ", and the store takes no uploads in parts" : ""}; nothing was staged`);
  const accept = args.accept ?? [];
  const fitsOne = args.size !== undefined && args.digest !== undefined && args.size <= lim.maxSingleBytes;
  if (revision === 4 && !(fitsOne && accept.includes(ARTIFACTS_ACCEPT_LINK))) {
    const offered = lim.parts !== undefined && (deps.partsOffered?.().offered ?? false);
    if (accept.includes(ARTIFACTS_ACCEPT_PARTS) && offered) return directPutBeginParts(deps, caller, args, { ...lim, parts: lim.parts! }, guard, reply, fits);
    if (fitsOne) throw notExecuted("failed-precondition", DIRECT.needsLinkPut);
    if (accept.includes(ARTIFACTS_ACCEPT_PARTS))
      throw notExecuted("unavailable", declared !== undefined && declared <= lim.maxSingleBytes ? PARTS.declareForOne : PARTS.pastSingle);
    throw notExecuted("failed-precondition", PARTS.mustParts);
  }
  if (args.size === undefined || args.digest === undefined) throw notExecuted("bad-request", "put-begin: declare the size and the digest; nothing was staged");
  // One store request: the caller must take a link.
  if (!accept.includes(ARTIFACTS_ACCEPT_LINK)) throw notExecuted("failed-precondition", DIRECT.needsLinkPut);
  if (deps.proofFailed()) throw notExecuted("unavailable", `put-begin: ${DIRECT.proofFailed}`);
  if (fits === undefined) throw notExecuted("unavailable", "put-begin: this serving connection cannot measure a reply, so no link is sent");
  const uploadId = randomBytes(16).toString("hex");
  // The bound check and the charge in one synchronous step: concurrent begins cannot pass it together.
  const over = deps.charges.charge(uploadId, caller, args.size, deps.now());
  if (over !== undefined) throw notExecuted("resource-exhausted", `put-begin: ${over}`);
  // The charge stays once the row's create was sent: it may have landed even if its reply was lost, and
  // then only the row's end (or the sweep's reconcile) may release it. Before that, a failure releases it.
  let rowSent = false;
  try {
    const generation = await currentGeneration(deps, guard, true);
    const now = deps.now();
    const ttl = Math.min(deps.objects.direct.linkTtlSeconds, ARTIFACT_LINK_MAX_TTL_SECONDS);
    const row: UploadRow = {
      state: "open", digest: args.digest!, owner: caller.owner, actor: caller.actor, uid: caller.uid, size: args.size!,
      name: args.name, mediaType: args.mediaType, linkExpiresAt: now + ttl * 1000, deadline: now + ARTIFACT_STAGE_TTL_MS,
      configId: deps.objects.direct.configId, generation: generation!,
    };
    const created = await deps.index.writeUpload(uploadId, { value: undefined, expect: 0 }, row, (w) => { guard(w); rowSent = true; }, "the upload row");
    if (created === undefined) throw notExecuted("unavailable", "put-begin: the upload id was taken; retry");
    deps.charges.settle(uploadId);
    let upload;
    try { upload = await deps.objects.direct.at(generation!).uploadLink(uploadId, args.digest!, args.size!); }
    catch { await failUpload(deps, uploadId, guard); throw unknown("unavailable", "put-begin: the store could not sign an upload link; retry"); }
    const out: ArtifactsPutBeginOutput | ArtifactsPutBeginOutputR4 = revision === 4 ? { uploadId, upload: withOrigin(upload) } : { uploadId, upload };
    if (!fits(out)) { await failUpload(deps, uploadId, guard); throw unknown("failed-precondition", `put-begin: ${DIRECT.linkTooBig}`); }
    reply("the put-begin reply");
    return out;
  } catch (e) {
    if (!rowSent) deps.charges.release(uploadId);
    throw e;
  }
}

/** CAS an upload row to `failed` from whatever live state it is in, and release its charge. */
export async function failUpload(deps: Pick<DirectDeps, "index" | "charges" | "now">, uploadId: string, guard: WriteGuard): Promise<void> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const r = await deps.index.upload(uploadId);
    if (r.value === undefined || r.value.state === "failed" || r.value.state === "committed") break;
    if ((await deps.index.writeUpload(uploadId, r, { ...r.value, state: "failed", endedAt: deps.now() }, guard, "failing the upload")) !== undefined) break;
  }
  deps.charges.release(uploadId);
}

/** `put-commit` on a direct store. `lock` is the in-process digest lock. An upload in parts answers with
 *  how the store checked its parts; `args` carries what revision 4 lets a commit declare. */
export async function directPutCommit(deps: DirectDeps, caller: Caller, uploadId: string, guard: WriteGuard,
  lock: <T>(digest: string, work: () => Promise<T>) => Promise<T>, args: { digest?: string; size?: number } = {}): Promise<ArtifactsPutCommitOutput | PartsReceipt> {
  const first = await deps.index.upload(uploadId);
  const row0 = first.value;
  if (row0 === undefined || row0.owner !== caller.owner || row0.actor !== caller.actor || row0.uid !== caller.uid)
    throw notExecuted("not-found", `put-commit: no upload ${uploadId} is staged for you; begin a new one`);
  const generation = await currentGeneration(deps, guard, false);
  if (generation !== row0.generation || row0.configId !== deps.objects.direct.configId) throw notExecuted("failed-precondition", DIRECT.storeChanged);
  if (row0.parts !== undefined) return directCommitParts(deps, caller, uploadId, args, guard, lock);
  if (row0.state === "committed") return row0.receipt!;
  if (row0.state === "failed") throw notExecuted("failed-precondition", DIRECT.noLonger);
  return lock(row0.digest, () => commitUnderLock(deps, caller, uploadId, guard));
}

async function commitUnderLock(deps: DirectDeps, caller: Caller, uploadId: string, guard: WriteGuard): Promise<ArtifactsPutCommitOutput> {
  let wrote = false;
  const g: WriteGuard = (w) => { guard(w); wrote = true; };
  const after = (code: Code, message: string) => (wrote ? unknown(code, message) : notExecuted(code, message));
  for (let step = 0; step < 16; step++) {
    const r = await deps.index.upload(uploadId);
    const row = r.value;
    if (row === undefined) throw notExecuted("not-found", `put-commit: no upload ${uploadId} is staged for you; begin a new one`);
    const at = deps.objects.direct.at(row.generation);
    const now = deps.now();
    if (row.state === "committed") return row.receipt!;
    if (row.state === "failed") throw after("failed-precondition", DIRECT.noLonger);
    if (row.state === "open") {
      const next = await openStep(deps, at, uploadId, r as Extract<Read<UploadRow>, { revision: number }>, now, g);
      if (next !== "continue") throw next.wrote || wrote ? unknown(next.code, next.message) : notExecuted(next.code, next.message);
      continue;
    }
    if (row.state === "finalizing") {
      if (now >= row.deadline + RECOVERY_WINDOW_MS) throw after("unavailable", DIRECT.unfinished);
      const copied = await copyStep(deps, at, uploadId, row, g);
      await deps.hold?.("after-copy");
      if (copied !== "ok") {
        if (copied === "bad") { await failUpload(deps, uploadId, g); throw unknown("failed-precondition", DIRECT.copyBad); }
        throw after("unavailable", DIRECT.noAnswer);
      }
      const ptr = await deps.index.pointer(row.digest);
      if (ptr.value?.state === "deleting" || ptr.value?.state === "claiming") throw after("unavailable", DIRECT.removing);
      // The copy may have taken long: the conditions of the intent are taken again now, not from before it.
      const at2 = deps.now();
      if (at2 >= row.deadline + RECOVERY_WINDOW_MS) throw after("unavailable", DIRECT.unfinished);
      if ((await currentGeneration(deps, g, false)) !== row.generation) throw after("failed-precondition", DIRECT.storeChanged);
      // The intent. Its revision orders this publication among every other: publication step 3 reads
      // it from the still-unstamped row and stamps it with the epoch, once.
      await deps.index.writeUpload(uploadId, r, { ...row, state: "publishing", publishingSince: at2 }, g, "the publishing intent");
      continue;
    }
    // publishing
    const outcome = await publish(deps, caller, uploadId, g);
    if (outcome.kind === "committed") return outcome.receipt;
    if (outcome.kind === "aborted") throw unknown("unavailable", outcome.message ?? DIRECT.removed);
    throw after("unavailable", outcome.message);
  }
  throw after("unavailable", "put-commit: the upload kept changing underneath this commit; retry");
}

type StepRefusal = { code: Code; message: string; wrote: boolean };

/** `open`: HEAD is the arbiter. Verified bytes mark the digest pending and move to `finalizing`. */
async function openStep(deps: DirectDeps, at: ArtifactStoreDirectAt, uploadId: string, r: { value: UploadRow; revision: number }, now: number, guard: WriteGuard): Promise<"continue" | StepRefusal> {
  const row = r.value;
  if (now >= row.deadline) { await failUpload(deps, uploadId, guard); return { code: "failed-precondition", message: DIRECT.noLonger, wrote: true }; }
  let staged: ArtifactStoredObject | "absent";
  try { staged = await at.staged(uploadId); }
  catch { return { code: "unavailable", message: DIRECT.noAnswer, wrote: false }; }
  if (staged === "absent") {
    if (now < row.linkExpiresAt + LATE_ARRIVAL_MS) return { code: "failed-precondition", message: DIRECT.notArrived, wrote: false };
    await failUpload(deps, uploadId, guard);
    return { code: "failed-precondition", message: DIRECT.linkExpired, wrote: true };
  }
  const bad = sha256Ok(staged, row.digest, row.size);
  if (bad !== undefined) {
    await failUpload(deps, uploadId, guard);
    // A refused stage is left to the stray pass until its link is spent; then it goes.
    if (stageRemovable(row, now)) await at.removeStaged(uploadId, guard).catch(() => {});
    return { code: "failed-precondition", message: `${bad}; nothing was committed`, wrote: true };
  }
  // No capacity check here: the upload's size passed the per-artifact cap at begin, and its staging
  // charge has been held since then. A verified upload is never refused for capacity at commit.
  await deps.index.markPending(row.digest, uploadId, guard);
  await deps.hold?.("after-marker");
  await deps.index.writeUpload(uploadId, r, { ...row, state: "finalizing", verified: { etag: staged.etag, size: staged.size, reservationId: randomUUID() } }, guard, "the finalizing claim");
  await deps.hold?.("after-finalizing");
  return "continue";
}

/** `finalizing`: the exact durable copy, verified by HEAD. "bad" means it does not verify. */
async function copyStep(deps: DirectDeps, at: ArtifactStoreDirectAt, uploadId: string, row: UploadRow, guard: WriteGuard): Promise<"ok" | "bad" | "ambiguous"> {
  try {
    let d = await at.durable(row.digest, uploadId);
    if (d === "absent") {
      await at.copy(uploadId, row.digest, row.verified!.etag, guard);
      d = await at.durable(row.digest, uploadId);
    }
    if (d === "absent") return "ambiguous";
    return safeCopy(d, row.digest, row.size) ? "ok" : "bad";
  } catch (e) {
    if (e instanceof EpEnvelopeError) throw e;
    return "ambiguous";
  }
}

/** One publication attempt. Run by the commit and by the reconciler. An upload in parts publishes only
 *  while its row carries `holdId`, the hold of the one that publishes it, so every write it makes is
 *  conditioned on that hold. */
export async function publish(deps: Pick<DirectDeps, "index" | "charges" | "now" | "objects" | "hold">, caller: Caller, uploadId: string, guard: WriteGuard, holdId?: string):
  Promise<{ kind: "committed"; receipt: ArtifactsPutCommitOutput } | { kind: "aborted"; message?: string } | { kind: "retry"; message: string }> {
  for (let attempt = 0; attempt < 8; attempt++) {
    const r = await deps.index.upload(uploadId);
    const row = r.value;
    if (row === undefined) return { kind: "retry", message: DIRECT.noLonger };
    if (row.state === "committed") return { kind: "committed", receipt: row.receipt! };
    if (row.state === "failed") return { kind: "aborted" };
    if (row.state !== "publishing" || !("revision" in r)) return { kind: "retry", message: DIRECT.noAnswer };
    if (row.parts !== undefined && (holdId === undefined || row.parts.hold?.id !== holdId)) return { kind: "retry", message: "put-commit: another holder took the commit; retry" };
    // Step 3: the pointer, and the epoch and sequence stamped together, once.
    let epoch = row.pointerEpoch;
    let seq = row.publishedSeq;
    if (epoch === undefined) {
      const p = await deps.index.pointer(row.digest);
      if (p.value?.state === "deleting" || p.value?.state === "claiming") return abort(deps, caller, uploadId, guard, undefined, holdId);
      // An object stored in parts is its uploader's own: no other upload shares it, and it shares none.
      if (p.value !== undefined && p.value.uploadId !== uploadId && (row.parts !== undefined || p.value.parts !== undefined))
        return abort(deps, caller, uploadId, guard, row.parts !== undefined
          ? "put-commit: an artifact of this digest was stored meanwhile; an upload in parts keeps an object of its own; begin again"
          : "put-commit: this digest is held by an object stored in parts, which no other upload shares; begin again", holdId);
      if (p.value === undefined) {
        const created: PointerRow = {
          uploadId, epoch: randomBytes(16).toString("hex"), size: row.size, name: row.name, mediaType: row.mediaType, generation: row.generation, state: "kept",
          ...(row.parts?.final !== undefined ? { parts: pointerParts(row) } : {}),
        };
        if ((await deps.index.writePointer(row.digest, p, created, guard, "the kept pointer")) === undefined) continue;
        await deps.hold?.("after-pointer");
        epoch = created.epoch;
      } else epoch = p.value.epoch;
      seq = r.revision;
      if ((await deps.index.writeUpload(uploadId, r, { ...row, pointerEpoch: epoch, publishedSeq: seq }, guard, "the publication stamp")) === undefined) continue;
      await deps.hold?.("after-stamp");
      continue;
    }
    const p = await deps.index.pointer(row.digest);
    if (p.value === undefined || p.value.state !== "kept" || p.value.epoch !== epoch) return abort(deps, caller, uploadId, guard, undefined, holdId);
    // Step 4: this caller's rows, each ordered on its own.
    const done = await writeCallerRows(deps, caller, row, epoch, seq!, guard);
    if (done === "aborted") return abort(deps, caller, uploadId, guard, undefined, holdId);
    // A later publication by this caller holds the reservation and has not written its possession yet.
    // It is a durable intent; this one stays `publishing` and is retried, by the caller or the reconciler.
    if (done === "wait") return { kind: "retry", message: DIRECT.laterPending };
    if (done === "retry") continue;
    await deps.hold?.("after-rows");
    // Step 5: the pointer still holds this epoch.
    const p2 = await deps.index.pointer(row.digest);
    if (p2.value === undefined || p2.value.state !== "kept" || p2.value.epoch !== epoch) return abort(deps, caller, uploadId, guard, undefined, holdId);
    // Step 6: the receipt, before any reply.
    const r3 = await deps.index.upload(uploadId);
    if (r3.value?.state !== "publishing" || !("revision" in r3)) continue;
    const receipt = { digest: row.digest, size: row.size };
    await deps.hold?.("before-receipt");
    const now = deps.now();
    if (r3.value.parts !== undefined && r3.value.parts.hold?.id !== holdId) return { kind: "retry", message: "put-commit: another holder took the commit; retry" };
    // The receipt releases the hold of an upload in parts in the same write.
    const ended: UploadRow = { ...r3.value, state: "committed", receipt, committedAt: now, endedAt: now };
    if (ended.parts !== undefined) ended.parts = { ...ended.parts, hold: undefined };
    if ((await deps.index.writeUpload(uploadId, r3, ended, guard, "the receipt")) === undefined) continue;
    deps.charges.release(uploadId);
    // Best effort: the marker, then the stage once its link is spent. Anything left is the stray pass's,
    // and nothing here touches a durable copy.
    await deps.index.unmarkPending(row.digest, uploadId, guard).catch(() => {});
    if (row.parts === undefined && stageRemovable(row, now)) await deps.objects.direct.at(row.generation).removeStaged(uploadId, guard).catch(() => {});
    return { kind: "committed", receipt };
  }
  return { kind: "retry", message: DIRECT.noAnswer };
}

/** Step 4. This caller's reservation, then possession, as one ordered handoff.
 *
 *  A row "outranks" this publication when it has this epoch and a later `publishedSeq`. Nothing that
 *  outranks this publication is ever replaced, and this publication settles only on a coherent pair:
 *   - its own possession, with its own reservation or none (a valid confirm consumed it; it is never
 *     brought back), or
 *   - a later publication's possession, which that publication writes only after its reservation.
 *  A later reservation without its possession is not a settled pair: that publication is a durable
 *  intent that will write it, so this one waits ("retry") and never acknowledges before the pair is
 *  whole. Its own row stays `publishing`, and the commit or the reconciler tries again. */
async function writeCallerRows(deps: Pick<DirectDeps, "index" | "now" | "hold">, caller: Caller, row: UploadRow, epoch: string, seq: number, guard: WriteGuard): Promise<"ok" | "retry" | "wait" | "aborted"> {
  const reservationId = row.verified!.reservationId;
  const mine = (v: { reservationId?: string } | undefined) => v?.reservationId === reservationId;
  const settled = (r: { possession: Read<DirectPossession>; reservation: Read<DirectReservation> }): "ok" | "wait" | "write" => {
    if (outranks(r.possession.value, epoch, seq)) return "ok";
    if (outranks(r.reservation.value, epoch, seq)) return "wait";
    if (mine(r.possession.value)) return mine(r.reservation.value) || r.reservation.value === undefined ? "ok" : "wait";
    return "write";
  };
  const first = await deps.index.callerRows(row.digest, caller);
  const s0 = settled(first);
  if (s0 !== "write") return s0;
  const ptr = await deps.index.pointer(row.digest);
  if (ptr.value === undefined || ptr.value.state !== "kept" || ptr.value.epoch !== epoch) return "aborted";
  const now = deps.now();
  if (!mine(first.reservation.value)) {
    const res: DirectReservation = { deadline: now + ARTIFACT_RESERVATION_TTL_MS, reservationId, pointerEpoch: epoch, publishedSeq: seq };
    if ((await deps.index.writeReservation(row.digest, caller, first.reservation, res, guard)) === undefined) return "retry";
    await deps.hold?.("after-reservation");
  }
  // Possession is written only while the reservation read with it is still this publication's own.
  const again = await deps.index.callerRows(row.digest, caller);
  const s1 = settled(again);
  if (s1 !== "write") return s1;
  if (!mine(again.reservation.value)) return "retry";
  const pos: DirectPossession = { size: row.size, name: row.name, mediaType: row.mediaType, committedAt: now, reservationId, pointerEpoch: epoch, publishedSeq: seq };
  if ((await deps.index.writePossession(row.digest, caller, again.possession, pos, guard)) === undefined) return "retry";
  // A later publication may have taken the reservation between that read and the possession write;
  // settle only once the pair is whole.
  const s2 = settled(await deps.index.callerRows(row.digest, caller));
  return s2 === "write" ? "retry" : s2;
}

/** Abort: remove this publication's own rows, then fail the row. The pointer is removal's. */
async function abort(deps: Pick<DirectDeps, "index" | "charges" | "now">, caller: Caller, uploadId: string, guard: WriteGuard, message?: string, holdId?: string): Promise<{ kind: "aborted"; message?: string } | { kind: "committed"; receipt: ArtifactsPutCommitOutput }> {
  const r = await deps.index.upload(uploadId);
  const row = r.value;
  if (row?.state === "committed") return { kind: "committed", receipt: row.receipt! };
  // An upload in parts is ended only by the holder of its row, conditioned on that hold.
  if (row?.parts !== undefined) return abortHeld(deps, caller, uploadId, guard, message, holdId);
  if (row !== undefined && row.verified !== undefined) {
    const { possession, reservation } = await deps.index.callerRows(row.digest, caller);
    const ours = (v: { reservationId?: string; pointerEpoch?: string } | undefined) => v?.reservationId === row.verified!.reservationId && (row.pointerEpoch === undefined || v?.pointerEpoch === row.pointerEpoch);
    if (possession.value !== undefined && ours(possession.value)) await deps.index.deletePossession(row.digest, caller, possession.revision, guard);
    if (reservation.value !== undefined && ours(reservation.value)) await deps.index.deleteReservation(row.digest, caller, reservation.revision, guard);
  }
  await failUpload(deps, uploadId, guard);
  if (row !== undefined) await deps.index.unmarkPending(row.digest, uploadId, guard).catch(() => {});
  return message === undefined ? { kind: "aborted" } : { kind: "aborted", message };
}

/** Abort a publication of an upload in parts: its own rows, then the row, every write conditioned on the
 *  row still carrying `holdId`. A holder that lost the row writes nothing more. */
async function abortHeld(deps: Pick<DirectDeps, "index" | "charges" | "now">, caller: Caller, uploadId: string, guard: WriteGuard, message: string | undefined, holdId: string | undefined):
  Promise<{ kind: "aborted"; message?: string }> {
  const lost = { kind: "aborted" as const, message: "put-commit: another holder took the commit; retry" };
  const r = await deps.index.upload(uploadId);
  const row = r.value;
  if (row === undefined || !("revision" in r) || holdId === undefined || row.parts?.hold?.id !== holdId) return lost;
  if (row.verified !== undefined) {
    const { possession, reservation } = await deps.index.callerRows(row.digest, caller);
    const ours = (v: { reservationId?: string; pointerEpoch?: string } | undefined) => v?.reservationId === row.verified!.reservationId && (row.pointerEpoch === undefined || v?.pointerEpoch === row.pointerEpoch);
    if (possession.value !== undefined && ours(possession.value)) await deps.index.deletePossession(row.digest, caller, possession.revision, guard);
    if (reservation.value !== undefined && ours(reservation.value)) await deps.index.deleteReservation(row.digest, caller, reservation.revision, guard);
  }
  const ended: UploadRow = { ...row, state: "failed", endedAt: deps.now(), parts: { ...row.parts, hold: undefined } };
  if ((await deps.index.writeUpload(uploadId, r, ended, guard, "failing the upload")) === undefined) return lost;
  deps.charges.release(uploadId);
  await deps.index.unmarkPending(row.digest, uploadId, guard).catch(() => {});
  return message === undefined ? { kind: "aborted" } : { kind: "aborted", message };
}

/** What a pointer to an object stored in parts records, from its row at publication. */
function pointerParts(row: UploadRow): PointerParts {
  const p = row.parts!;
  return { ...(p.partSize !== undefined ? { partSize: p.partSize } : {}), count: p.final!.count, partsDigest: p.final!.partsDigest, attempt: p.attempt! };
}

/** `fetch-chunk` on a direct store, after the fetch gate. */
export async function directFetchChunk(deps: DirectDeps, record: ArtifactStoreRecord & { uploadId: string; generation: string; parts?: PointerParts }, args: { offset: number; accept?: string[] },
  reply: (what: string) => void, fits: ((v: unknown) => boolean) | undefined) {
  if (!(args.accept ?? []).includes(ARTIFACTS_ACCEPT_LINK)) throw notExecuted("failed-precondition", DIRECT.needsLinkFetch);
  if (args.offset > record.size) throw notExecuted("bad-request", `fetch-chunk: offset ${args.offset} is past the ${record.size}-byte artifact`);
  if (args.offset === record.size) { reply("the chunk reply"); return { data: "", complete: true }; }
  if (deps.proofFailed()) throw notExecuted("unavailable", `fetch-chunk: ${DIRECT.proofFailed}`);
  if (fits === undefined) throw notExecuted("unavailable", "fetch-chunk: this serving connection cannot measure a reply, so no link is sent");
  // Sign only for a pointer of the generation the bound store holds.
  if ((await currentGeneration(deps, () => {}, false)) !== record.generation) throw notExecuted("unavailable", "fetch-chunk: the artifact store changed; retry");
  const length = Math.min(ARTIFACT_RANGE_MAX, record.size - args.offset);
  const at = deps.objects.direct.at(record.generation);
  let link;
  if (record.parts === undefined) link = await at.rangeLink(record.digest, record.uploadId, args.offset, length);
  else {
    if (at.parts === undefined) throw notExecuted("unavailable", "fetch-chunk: the store has no operations for objects stored in parts; an operator must check it");
    link = await at.parts.rangeLink(record.uploadId, args.offset, length);
  }
  const out = { link, length, complete: args.offset + length >= record.size };
  if (!fits(out)) throw notExecuted("failed-precondition", `fetch-chunk: ${DIRECT.linkTooBig}`);
  reply("the chunk reply");
  return out;
}
