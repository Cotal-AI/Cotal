/**
 * The `artifacts` direct path (SPEC 13.23, revision 3). On a
 * store that takes bytes itself, the daemon decides and signs, and the bytes go between the client and
 * the store: `put-begin` returns an upload link, `put-commit` verifies the store's own SHA-256 and
 * publishes, and each `fetch-chunk` returns a link for one range.
 *
 * Cross-holder exclusion is CAS on exact keys (`artifact-direct-index.ts`), never the in-process digest
 * lock, which only orders retries inside one daemon. Every link is a bearer: it rides only in the
 * reply, and is never logged, stored or put in an error.
 */
import { randomBytes, randomUUID } from "node:crypto";
import {
  ARTIFACT_DOWNLOAD_LINK_TTL_SECONDS, ARTIFACT_LINK_MAX_TTL_SECONDS, ARTIFACT_RANGE_MAX, ARTIFACT_RESERVATION_TTL_MS, ARTIFACT_STAGE_TTL_MS, ARTIFACTS_ACCEPT_LINK, artifactSendMs,
  EpEnvelopeError, type ArtifactsPutBeginOutput, type ArtifactsPutCommitOutput, type ArtifactStoreDirect, type ArtifactStoreDirectAt,
  type ArtifactStoreGuard, type ArtifactStoreRecord, type ArtifactStoreSpace, type ArtifactStoredObject,
} from "@cotal-ai/core";
import type { Caller, WriteGuard } from "./artifact-index.js";
import { DirectIndex, outranks, type DirectPossession, type DirectReservation, type PointerRow, type Read, type UploadRow } from "./artifact-direct-index.js";
import { DirectCharges } from "./artifact-direct-charges.js";

type Code = "permission-denied" | "bad-request" | "unavailable" | "failed-precondition" | "not-found" | "resource-exhausted";
const notExecuted = (code: Code, message: string): EpEnvelopeError => new EpEnvelopeError(code, message, undefined, "not-executed");
const unknown = (code: Code, message: string): EpEnvelopeError => new EpEnvelopeError(code, message, undefined, "unknown");

/** How long past the time its bytes take a request that started in time may still land. */
export const LATE_ARRIVAL_MS = 5 * 60 * 1000;
/** How long the row's write and the store's signature may take. The row is written first and has to name an expiry
 *  no earlier than the link's own, so it allows for this, and a link that ends later is not handed out. */
const SIGNING_MS = 60 * 1000;
/** How long one removal waits for the store's answer. A commit's reply and the digest's lock wait with it, and so does
 *  a sweep. */
const REMOVAL_WAIT_MS = 5 * 1000;

/** Until when an upload may still land: a request may start until its link expires, and then sends all its bytes. */
const landsBy = (row: Pick<UploadRow, "linkExpiresAt" | "size">): number => row.linkExpiresAt + artifactSendMs(row.size) + LATE_ARRIVAL_MS;

/** Whether an upload's stage may be deleted at `now`. While a request on its link can still land, the
 *  key stays: `if-none-match: *` refuses a second use only while it exists, so deleting it early would let
 *  the same link store the bytes again. An ended upload's stage is emptied until then ({@link clearUpload}),
 *  and the stray pass removes it once the link is spent. */
export const stageRemovable = (row: Pick<UploadRow, "linkExpiresAt" | "size">, now: number): boolean => now >= landsBy(row);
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
  unproved: "the daemon cannot verify right now that this space's artifacts are in the bound store; retry after it has repaired its index",
});

const SAFE = { contentType: "application/octet-stream", contentDisposition: "attachment", cacheControl: "private, no-store" } as const;

/** Why a store does not serve an index whose rows were written for the store at `configId`. */
export const inOtherStore = (configId: string): string => `this space's artifacts are in another store (${configId.slice(0, 12)}); put that store back, or clean the space's store`;

/** What the direct handlers need from the endpoint. */
export interface DirectDeps {
  objects: ArtifactStoreSpace & { direct: ArtifactStoreDirect };
  index: DirectIndex;
  charges: DirectCharges;
  /** Whether the last daily proof failed: new links are refused while it does. */
  proofFailed: () => boolean;
  now: () => number;
  /** Ordered test barriers inside the real direct path. Absent in a running daemon. */
  hold?: (point: DirectHoldPoint) => Promise<void>;
}

/** Where a test may hold the direct path. */
export type DirectHoldPoint = "after-marker" | "after-finalizing" | "after-copy" | "after-intent" | "after-pointer" | "after-stamp" | "after-reservation" | "after-rows" | "before-receipt";

export const newGeneration = (): string => randomBytes(8).toString("hex");

/** The generation the space's marker names, read only. Undefined while the index holds nothing of a direct
 *  store. When this daemon has read a marker and cannot read one now, the index does not say whose it is, so
 *  nothing is served until the sweep, an upload or a restart has put the marker back. */
export async function ownedGeneration(index: DirectIndex, command: string): Promise<string | undefined> {
  const r = await index.generation();
  if (r.value !== undefined) return r.value.generation;
  if (r.otherStore !== undefined) throw notExecuted("failed-precondition", `${command}: ${inOtherStore(r.otherStore)}`);
  if (index.known !== undefined) throw notExecuted("unavailable", `${command}: ${DIRECT.unproved}`);
  return undefined;
}

/** The generation new uploads of the space go under, for a caller that may write. With `allocate`, the
 *  first one is made. A marker that is gone, or that something else replaced, is written again as this daemon
 *  last knew it. */
export async function currentGeneration(deps: Pick<DirectDeps, "index" | "objects">, guard: WriteGuard, allocate: boolean): Promise<string | undefined> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const r = await deps.index.generation();
    if (r.value !== undefined) return r.value.generation;
    if (r.otherStore !== undefined) throw notExecuted("failed-precondition", `artifacts: ${inOtherStore(r.otherStore)}`);
    const row = deps.index.known ?? (allocate ? { generation: newGeneration(), configId: deps.objects.direct.configId } : undefined);
    if (row === undefined) return undefined;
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

/** The refusals of `put-begin` on a direct store that depend on the caller alone. They come before the storage
 *  limit, so a caller that cannot use a link is told so whether or not its file would fit. */
export function directPutChecks(args: { accept?: string[] }, measures: boolean): void {
  if (!(args.accept ?? []).includes(ARTIFACTS_ACCEPT_LINK)) throw notExecuted("failed-precondition", DIRECT.needsLinkPut);
  if (!measures) throw notExecuted("unavailable", "put-begin: this serving connection cannot measure a reply, so no link is sent");
}

/** `put-begin` on a direct store, after the caller fence, size bounds, `admits`, {@link directPutChecks} and the
 *  storage limit. */
export async function directPutBegin(deps: DirectDeps, caller: Caller, args: { name: string; mediaType: string; size: number; digest: string; accept?: string[] },
  guard: WriteGuard, reply: (what: string) => void, fits: (v: unknown) => boolean,
  { checkAccess, notAfter }: { checkAccess?: () => Promise<void>; notAfter?: number } = {}): Promise<ArtifactsPutBeginOutput> {
  // Here and no earlier: the daily proof can fail while the upload waits for the storage limit.
  if (deps.proofFailed()) throw notExecuted("unavailable", `put-begin: ${DIRECT.proofFailed}`);
  if (notAfter !== undefined && deps.objects.direct.supportsUploadLinkDeadline !== true)
    throw notExecuted("failed-precondition", "put-begin: the store cannot sign a bounded upload link");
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
      state: "open", digest: args.digest, owner: caller.owner, actor: caller.actor, uid: caller.uid, size: args.size,
      name: args.name, mediaType: args.mediaType, linkExpiresAt: Math.min(now + ttl * 1000 + SIGNING_MS, (notAfter ?? Infinity) * 1000),
      deadline: now + ARTIFACT_STAGE_TTL_MS + artifactSendMs(args.size),
      configId: deps.objects.direct.configId, generation: generation!,
    };
    const created = await deps.index.writeUpload(uploadId, { value: undefined, expect: 0 }, row, (what) => {
      const checked = checkAccess ? checkAccess().then(() => guard(what)) : guard(what);
      if (checked) return checked.then(() => { rowSent = true; });
      rowSent = true;
    }, "the upload row");
    if (created === undefined) throw notExecuted("unavailable", "put-begin: the upload id was taken; retry");
    deps.charges.settle(uploadId);
    reply("signing the upload link");
    let upload;
    try {
      upload = await deps.objects.direct.at(generation!).uploadLink(uploadId, args.digest, args.size, notAfter === undefined ? undefined : { notAfter });
      if (!(Date.parse(upload.expiresAt) <= row.linkExpiresAt)) throw new Error("the link ends later than its row says");
    } catch { await dropUpload(deps, uploadId, guard); throw unknown("unavailable", "put-begin: the store could not sign an upload link; retry"); }
    const out: ArtifactsPutBeginOutput = { uploadId, upload };
    if (!fits(out)) { await dropUpload(deps, uploadId, guard); throw unknown("failed-precondition", `put-begin: ${DIRECT.linkTooBig}`); }
    reply("the put-begin reply");
    return out;
  } catch (e) {
    if (!rowSent) deps.charges.release(uploadId);
    throw e;
  }
}

/** CAS an upload row to `failed` from whatever live state it is in. `left` is whether the store may hold bytes of it.
 *  Returns false when others kept writing the row, so that it may still be live. */
async function failRow(deps: Pick<DirectDeps, "index" | "now">, uploadId: string, guard: WriteGuard, left: boolean): Promise<boolean> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const r = await deps.index.upload(uploadId);
    if (r.value === undefined || endedRow(r.value)) return true;
    const row: UploadRow = { ...r.value, state: "failed", endedAt: deps.now(), ...(left ? { left } : {}) };
    if ((await deps.index.writeUpload(uploadId, r, row, guard, "failing the upload")) !== undefined) return true;
  }
  return false;
}

/** Fail an upload whose link never left the daemon, so the store holds nothing of it. */
async function dropUpload(deps: Pick<DirectDeps, "index" | "charges" | "now">, uploadId: string, guard: WriteGuard): Promise<void> {
  if (await failRow(deps, uploadId, guard, false)) deps.charges.release(uploadId);
}

/** Fail an upload and clear what it left. */
async function failUpload(deps: ClearDeps, uploadId: string, guard: WriteGuard, lease?: ArtifactStoreGuard): Promise<void> {
  await failRow(deps, uploadId, guard, true);
  await clearUpload(deps, uploadId, guard, undefined, lease);
}

export const endedRow = (row: UploadRow): boolean => row.state === "committed" || row.state === "failed";

type ClearDeps = Pick<DirectDeps, "index" | "charges" | "now" | "objects"> & {
  /** The caller clears what the upload left itself, once this work is done. */
  clearsLater?: true;
};

/** What the durable copy of an upload is: `kept` when the digest's pointer names it, `stray` when nothing can name it,
 *  and `unknown` when the index does not say. */
export type CopyStanding = "kept" | "stray" | "unknown";

/** What came of a removal: `late` when the store had not answered within {@link REMOVAL_WAIT_MS}. One it finishes after
 *  that counts only once it is asked again: every removal here can be repeated. A store that throws before it returns a
 *  promise has `refused`, like one whose promise fails. */
export type Removed = "done" | "refused" | "late";

export async function removed(remove: () => Promise<void>, refusal: (e: Error) => void = () => {}): Promise<Removed> {
  let timer: NodeJS.Timeout | undefined;
  const answer = (async () => remove())().then((): Removed => "done", (e: Error): Removed => { refusal(e); return "refused"; });
  try { return await Promise.race([answer, new Promise<Removed>((r) => { timer = setTimeout(() => r("late"), REMOVAL_WAIT_MS); })]); }
  finally { clearTimeout(timer); }
}

/** Remove what an ended upload left in the store: the bytes of its stage, and its copy when that is a stray. Its row
 *  says `left` from its end until both are settled. That long it is charged, and a later sweep, by whichever daemon,
 *  tries again. Each is asked for whatever came of the other. `standing` judges the copy. With no pointer only the
 *  sweep can, so it passes its own. Returns `done` once nothing is left to do. */
export async function clearUpload(deps: ClearDeps, uploadId: string, guard: WriteGuard,
  standing = (row: UploadRow) => copyByPointer(deps, uploadId, row), lease?: ArtifactStoreGuard): Promise<Removed> {
  if (deps.clearsLater) return "done";
  try {
    const r = await deps.index.upload(uploadId);
    if (r.value === undefined || !endedRow(r.value)) return "done";
    const { left, ...row } = r.value;
    if (left) {
      // Another daemon can end the row before failRow writes, so cleanup may be the first effect.
      if (lease) await guard("clearing the ended upload");
      deps.charges.end(uploadId, { owner: row.owner, actor: row.actor, uid: row.uid }, row.size, deps.now());
      const at = deps.objects.direct.at(row.generation);
      const storeGuard = lease ?? guard;
      const stage = await removed(() => stageRemovable(row, deps.now()) ? at.removeStaged(uploadId, storeGuard) : at.emptyStaged(uploadId, storeGuard));
      const made = row.verified === undefined ? "kept" : await standing(row);
      const copy = made === "stray" ? await removed(() => at.removeDurable(row.digest, uploadId, storeGuard)) : made === "kept" ? "done" : "refused";
      if (stage === "late" || copy === "late") return "late";
      if (stage === "refused" || copy === "refused") return "refused";
      if ((await deps.index.writeUpload(uploadId, r, row, guard, "the cleared upload")) === undefined) return "refused";
    }
  } catch { return "refused"; }
  deps.charges.release(uploadId);
  return "done";
}

async function copyByPointer(deps: Pick<DirectDeps, "index">, uploadId: string, row: UploadRow): Promise<CopyStanding> {
  const pointer = (await deps.index.pointer(row.digest)).value;
  return pointer === undefined ? "unknown" : pointer.uploadId === uploadId ? "kept" : "stray";
}

/** `put-commit` on a direct store. `lock` is the in-process digest lock. */
export async function directPutCommit(deps: DirectDeps, caller: Caller, uploadId: string, guard: WriteGuard,
  lock: <T>(digest: string, work: () => Promise<T>) => Promise<T>, live?: { checkIntent(): Promise<void>; lease: ArtifactStoreGuard }): Promise<ArtifactsPutCommitOutput> {
  const first = await deps.index.upload(uploadId);
  const row0 = first.value;
  if (row0 === undefined || row0.owner !== caller.owner || row0.actor !== caller.actor || row0.uid !== caller.uid)
    throw notExecuted("not-found", `put-commit: no upload ${uploadId} is staged for you; begin a new one`);
  const generation = await ownedGeneration(deps.index, "put-commit");
  if (generation !== row0.generation || row0.configId !== deps.objects.direct.configId) throw notExecuted("failed-precondition", DIRECT.storeChanged);
  if (row0.state === "committed") return row0.receipt!;
  if (row0.state === "failed") throw notExecuted("failed-precondition", DIRECT.noLonger);
  return lock(row0.digest, () => commitUnderLock(deps, caller, uploadId, guard, live));
}

async function commitUnderLock(deps: DirectDeps, caller: Caller, uploadId: string, guard: WriteGuard,
  live?: { checkIntent(): Promise<void>; lease: ArtifactStoreGuard }): Promise<ArtifactsPutCommitOutput> {
  let wrote = false;
  const g: WriteGuard = (what) => {
    const checked = guard(what);
    if (checked) return checked.then(() => { wrote = true; });
    wrote = true;
  };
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
      const next = await openStep(deps, at, uploadId, r as Extract<Read<UploadRow>, { revision: number }>, now, g, live?.lease);
      if (next !== "continue") throw next.wrote || wrote ? unknown(next.code, next.message) : notExecuted(next.code, next.message);
      continue;
    }
    if (row.state === "finalizing") {
      if (now >= row.deadline + RECOVERY_WINDOW_MS) throw after("unavailable", DIRECT.unfinished);
      const copied = await copyStep(at, uploadId, row, g, live?.lease);
      await deps.hold?.("after-copy");
      if (copied !== "ok") {
        if (copied === "bad") { await failUpload(deps, uploadId, g, live?.lease); throw unknown("failed-precondition", DIRECT.copyBad); }
        throw after("unavailable", DIRECT.noAnswer);
      }
      const ptr = await deps.index.pointer(row.digest);
      if (ptr.value?.state === "deleting" || ptr.value?.state === "claiming") throw after("unavailable", DIRECT.removing);
      // The copy may have taken long: the conditions of the intent are taken again now, not from before it.
      const at2 = deps.now();
      if (at2 >= row.deadline + RECOVERY_WINDOW_MS) throw after("unavailable", DIRECT.unfinished);
      const owned = await ownedGeneration(deps.index, "put-commit").catch((e: unknown) => { throw e instanceof EpEnvelopeError ? after(e.code as Code, e.message) : e; });
      if (owned !== row.generation) throw after("failed-precondition", DIRECT.storeChanged);
      // The intent. Its revision orders this publication among every other: publication step 3 reads
      // it from the still-unstamped row and stamps it with the epoch, once.
      const intentGuard: WriteGuard = live ? async what => { await live.checkIntent(); await g(what); } : g;
      const intent = await deps.index.writeUpload(uploadId, r, { ...row, state: "publishing", publishingSince: at2 }, intentGuard, "the publishing intent").catch(async (error: unknown) => {
        if (live && error instanceof EpEnvelopeError && error.code === "permission-denied") {
          // End only the finalizing revision we checked. An intent confirmed by another attempt stands.
          await deps.index.writeUpload(uploadId, r, { ...row, state: "failed", endedAt: deps.now(), left: true }, live.lease,
            "ending the refused upload").catch(() => undefined);
        }
        throw error;
      });
      if (intent !== undefined) await deps.hold?.("after-intent");
      continue;
    }
    // publishing
    // The durable intent already authorized publication. A caller revocation cannot undo it.
    const outcome = await publish(deps, caller, uploadId, live?.lease ?? g);
    if (outcome.kind === "committed") return outcome.receipt;
    if (outcome.kind === "aborted") throw unknown("unavailable", DIRECT.removed);
    throw after("unavailable", outcome.message);
  }
  throw after("unavailable", "put-commit: the upload kept changing underneath this commit; retry");
}

type StepRefusal = { code: Code; message: string; wrote: boolean };

/** `open`: HEAD is the arbiter. Verified bytes mark the digest pending and move to `finalizing`. */
async function openStep(deps: DirectDeps, at: ArtifactStoreDirectAt, uploadId: string, r: { value: UploadRow; revision: number }, now: number,
  guard: WriteGuard, lease?: ArtifactStoreGuard): Promise<"continue" | StepRefusal> {
  const row = r.value;
  if (now >= row.deadline) { await failUpload(deps, uploadId, guard, lease); return { code: "failed-precondition", message: DIRECT.noLonger, wrote: true }; }
  let staged: ArtifactStoredObject | "absent";
  try { staged = await at.staged(uploadId); }
  catch { return { code: "unavailable", message: DIRECT.noAnswer, wrote: false }; }
  if (staged === "absent") {
    if (now < landsBy(row)) return { code: "failed-precondition", message: DIRECT.notArrived, wrote: false };
    await failUpload(deps, uploadId, guard, lease);
    return { code: "failed-precondition", message: DIRECT.linkExpired, wrote: true };
  }
  const bad = sha256Ok(staged, row.digest, row.size);
  if (bad !== undefined) {
    await failUpload(deps, uploadId, guard, lease);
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
async function copyStep(at: ArtifactStoreDirectAt, uploadId: string, row: UploadRow, guard: WriteGuard,
  lease?: ArtifactStoreGuard): Promise<"ok" | "bad" | "ambiguous"> {
  try {
    let d = await at.durable(row.digest, uploadId);
    if (d === "absent") {
      if (lease) await guard("the durable copy");
      await at.copy(uploadId, row.digest, row.verified!.etag, lease ?? guard);
      d = await at.durable(row.digest, uploadId);
    }
    if (d === "absent") return "ambiguous";
    return safeCopy(d, row.digest, row.size) ? "ok" : "bad";
  } catch (e) {
    if (e instanceof EpEnvelopeError) throw e;
    return "ambiguous";
  }
}

/** One publication attempt. Run by the commit and by the reconciler. */
export async function publish(deps: ClearDeps & Pick<DirectDeps, "hold">, caller: Caller, uploadId: string, guard: WriteGuard):
  Promise<{ kind: "committed"; receipt: ArtifactsPutCommitOutput } | { kind: "aborted" } | { kind: "retry"; message: string }> {
  for (let attempt = 0; attempt < 8; attempt++) {
    const r = await deps.index.upload(uploadId);
    const row = r.value;
    if (row === undefined) return { kind: "retry", message: DIRECT.noLonger };
    if (row.state === "committed") return { kind: "committed", receipt: row.receipt! };
    if (row.state === "failed") return { kind: "aborted" };
    if (row.state !== "publishing" || !("revision" in r)) return { kind: "retry", message: DIRECT.noAnswer };
    // Step 3: the pointer, and the epoch and sequence stamped together, once.
    let epoch = row.pointerEpoch;
    let seq = row.publishedSeq;
    if (epoch === undefined) {
      const p = await deps.index.pointer(row.digest);
      if (p.value?.state === "deleting" || p.value?.state === "claiming") return abort(deps, caller, uploadId, guard);
      if (p.value === undefined) {
        const created: PointerRow = { uploadId, epoch: randomBytes(16).toString("hex"), size: row.size, name: row.name, mediaType: row.mediaType, generation: row.generation, state: "kept" };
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
    if (p.value === undefined || p.value.state !== "kept" || p.value.epoch !== epoch) return abort(deps, caller, uploadId, guard);
    // Step 4: this caller's rows, each ordered on its own.
    const done = await writeCallerRows(deps, caller, row, epoch, seq!, guard);
    if (done === "aborted") return abort(deps, caller, uploadId, guard);
    // A later publication by this caller holds the reservation and has not written its possession yet.
    // It is a durable intent; this one stays `publishing` and is retried, by the caller or the reconciler.
    if (done === "wait") return { kind: "retry", message: DIRECT.laterPending };
    if (done === "retry") continue;
    await deps.hold?.("after-rows");
    // Step 5: the pointer still holds this epoch.
    const p2 = await deps.index.pointer(row.digest);
    if (p2.value === undefined || p2.value.state !== "kept" || p2.value.epoch !== epoch) return abort(deps, caller, uploadId, guard);
    // Step 6: the receipt, before any reply.
    const r3 = await deps.index.upload(uploadId);
    if (r3.value?.state !== "publishing" || !("revision" in r3)) continue;
    const receipt = { digest: row.digest, size: row.size };
    await deps.hold?.("before-receipt");
    const now = deps.now();
    if ((await deps.index.writeUpload(uploadId, r3, { ...r3.value, state: "committed", receipt, committedAt: now, endedAt: now, left: true }, guard, "the receipt")) === undefined) continue;
    // Best effort: the marker, then what the upload left.
    await deps.index.unmarkPending(row.digest, uploadId, guard).catch(() => {});
    await clearUpload(deps, uploadId, guard);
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
async function abort(deps: ClearDeps, caller: Caller, uploadId: string, guard: WriteGuard): Promise<{ kind: "aborted" } | { kind: "committed"; receipt: ArtifactsPutCommitOutput }> {
  const r = await deps.index.upload(uploadId);
  const row = r.value;
  if (row?.state === "committed") return { kind: "committed", receipt: row.receipt! };
  if (row !== undefined && row.verified !== undefined) {
    const { possession, reservation } = await deps.index.callerRows(row.digest, caller);
    const ours = (v: { reservationId?: string; pointerEpoch?: string } | undefined) => v?.reservationId === row.verified!.reservationId && (row.pointerEpoch === undefined || v?.pointerEpoch === row.pointerEpoch);
    if (possession.value !== undefined && ours(possession.value)) await deps.index.deletePossession(row.digest, caller, possession.revision, guard);
    if (reservation.value !== undefined && ours(reservation.value)) await deps.index.deleteReservation(row.digest, caller, reservation.revision, guard);
  }
  await failUpload(deps, uploadId, guard);
  if (row !== undefined) await deps.index.unmarkPending(row.digest, uploadId, guard).catch(() => {});
  return { kind: "aborted" };
}

/** Whether a download link of this store ends after {@link ARTIFACT_DOWNLOAD_LINK_TTL_SECONDS}. One that does not tell its
 *  time signs for as long as it is set to: where this computer's clock is behind, a link that short would be over
 *  before it is used. */
export const endsDownloadLinks = (direct: ArtifactStoreDirect): boolean => direct.supportsRangeLinkDeadline === true && direct.now !== undefined;

/** `fetch-chunk` on a direct store, after the fetch gate, which verified that the index is this store's.
 *  `notAfter` is when the serving credential ends. */
export async function directFetchChunk(deps: DirectDeps, record: ArtifactStoreRecord & { uploadId: string; generation: string }, args: { offset: number; accept?: string[] },
  reply: (what: string) => void, fits: ((v: unknown) => boolean) | undefined, notAfter?: number, linkSigned?: (expiresAt: string) => void) {
  if (!(args.accept ?? []).includes(ARTIFACTS_ACCEPT_LINK)) throw notExecuted("failed-precondition", DIRECT.needsLinkFetch);
  if (args.offset > record.size) throw notExecuted("bad-request", `fetch-chunk: offset ${args.offset} is past the ${record.size}-byte artifact`);
  if (args.offset === record.size) { reply("the chunk reply"); return { data: "", complete: true }; }
  if (deps.proofFailed()) throw notExecuted("unavailable", `fetch-chunk: ${DIRECT.proofFailed}`);
  if (fits === undefined) throw notExecuted("unavailable", "fetch-chunk: this serving connection cannot measure a reply, so no link is sent");
  const length = Math.min(ARTIFACT_RANGE_MAX, record.size - args.offset);
  if (notAfter !== undefined && deps.objects.direct.supportsRangeLinkDeadline !== true)
    throw notExecuted("failed-precondition", "fetch-chunk: the store cannot sign a bounded download link");
  reply("signing the chunk link");
  const { direct } = deps.objects, over = endsDownloadLinks(direct) ? Math.floor(direct.now!() / 1000) + ARTIFACT_DOWNLOAD_LINK_TTL_SECONDS : undefined;
  const end = over === undefined ? notAfter : Math.min(over, notAfter ?? Infinity);
  let link;
  try {
    link = await direct.at(record.generation).rangeLink(record.digest, record.uploadId, args.offset, length, end === undefined ? undefined : { notAfter: end });
  } catch { throw notExecuted("unavailable", "fetch-chunk: the store could not sign a download link; retry"); }
  linkSigned?.(link.expiresAt);
  if (end !== undefined && !(Date.parse(link.expiresAt) <= end * 1000))
    throw notExecuted("unavailable", "fetch-chunk: the signed link lasts longer than it may");
  const out = { link, length, complete: args.offset + length >= record.size };
  if (!fits(out)) throw notExecuted("failed-precondition", `fetch-chunk: ${DIRECT.linkTooBig}`);
  reply("the chunk reply");
  return out;
}
