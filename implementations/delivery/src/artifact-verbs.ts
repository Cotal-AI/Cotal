/**
 * The put, fetch, confirm-attach, pin, share and unshare handlers of the `artifacts` endpoint (A1, plan
 * sections 5 and 6). `list` lives beside the bind in `artifacts-endpoint.ts`.
 *
 * Every handler runs the caller fence first. Fetch runs the channel read gate before any digest,
 * attachment or object branch, including the choice of error code (S7), so a caller who may not read
 * the channel learns nothing about any digest. Every refusal before an effect carries `not-executed`.
 *
 * One in-process lock per digest serializes commit, confirm, pin and the sweep on this daemon (the
 * N=1 lease holder).
 *
 * The serve fence (E18). Every handler checks its serving generation immediately before each store
 * write (inside the index and object layers, so a CAS retry or a rollback is checked too) and before
 * its reply. Until a request's first write lands a fence refusal says `not-executed`; after that it
 * says `unknown`, because a refusal after an effect must not claim nothing ran (SPEC 13.3). A read-only
 * handler checks before its reply, so a fetch answered across a lease loss is not sent.
 *
 * Bytes are staged in storage framing and charged until released (E17, E20; `artifact-staging.ts`).
 *
 * confirm-attach refuses with ONE collapsed tuple for every reason a caller is not entitled (S6): no
 * such post, someone else's post, another channel, no reference to the digest, no possession, bytes
 * gone. The tuple carries no details.
 *
 * A share is an attachment whose place is one lifecycle instead of a channel. Its ref is no secret to rely
 * on: every use also checks that the caller is one of the two lifecycles the row names.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  AmbiguousAclAlias, ARTIFACT_ATTACHMENT_TTL_MS, ARTIFACT_CHUNK_MAX, ARTIFACT_MAX_BYTES, ARTIFACT_RESERVATION_TTL_MS,
  assertLifecycleToken, EpEnvelopeError, principalKey,
  type ArtifactsConfirmAttachInput, type ArtifactsFetchBeginInput, type ArtifactsFetchBeginOutput, type ArtifactsFetchChunkInput, type ArtifactsFetchFrom,
  type ArtifactsFetchChunkReply, type ArtifactsPinInput, type ArtifactsPutBeginInput, type ArtifactsPutBeginOutput,
  type ArtifactsPutChunkInput, type ArtifactsPutChunkOutput, type ArtifactsPutCommitInput, type ArtifactsPutCommitOutput,
  type ArtifactsShareInput, type ArtifactsShareOutput, type ArtifactsUnshareInput,
  type ArtifactStoreGuard, type ArtifactStoreSpace, type EpCaller, type EpServeContext,
} from "@cotal-ai/core";
import { madeFor, sharesOf, type ArtifactIndex, type AttachmentRow, type Caller, type ShareEnds, type WriteGuard } from "./artifact-index.js";
import { concreteChannel, sharePlace } from "./artifact-keys.js";
import { TooManyIndexRows, type IndexRows } from "./artifact-index-rows.js";
import type { ChatEntryForConfirm } from "./artifact-chat-read.js";
import { stagedBlocks, StagingLedger, STREAM_WINDOW_BYTES, type AppendRefusal, type StagedUpload, type StreamedBlock } from "./artifact-staging.js";
import type { ServeScope } from "./endpoint-bind.js";
import { directFetchChunk, directPutBegin, directPutChecks, directPutCommit, DIRECT, ownedGeneration, type DirectDeps } from "./artifact-direct.js";
import type { DirectRecord } from "./artifact-direct-objects.js";
import { liveArtifactCheck, recheckFileResourceBeforeReply } from "./live-artifact-ingress.js";

type Code = "permission-denied" | "bad-request" | "unavailable" | "failed-precondition" | "not-found" | "resource-exhausted" | "conflict" | "expired" | "deadline-exceeded";
const notExecuted = (code: Code, message: string): EpEnvelopeError => new EpEnvelopeError(code, message, undefined, "not-executed");

/** The one confirm-attach refusal (S6). Built fresh, with no details, every time. */
export const CONFIRM_REFUSAL = Object.freeze({ code: "permission-denied" as const, message: "confirm-attach: not authorized for that artifact" });
const confirmRefused = (): EpEnvelopeError => notExecuted(CONFIRM_REFUSAL.code, CONFIRM_REFUSAL.message);

/** Fetch's two digest answers, reachable only after the read gate (S7). */
export const FETCH_UNKNOWN = "unknown digest";
export const FETCH_EXPIRED = "artifact expired";

/** The largest fetch-chunk reply this handler builds; the broker's own payload limit still applies. */
const FETCH_REPLY_CEILING = 512 * 1024;

/** One in-process lock per digest. Work for one digest runs one at a time, in arrival order. */
export class DigestLocks {
  private readonly tails = new Map<string, Promise<void>>();
  async run<T>(digest: string, work: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(digest) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => { release = r; });
    const tail = prev.then(() => mine);
    this.tails.set(digest, tail);
    await prev;
    try { return await work(); }
    finally {
      release();
      if (this.tails.get(digest) === tail) this.tails.delete(digest);
    }
  }
  /** Run `work` now, or not at all while any other work holds or awaits `digest`: then this answers undefined at once.
   *  A sweep takes its turns this way, so a request that a store keeps waiting holds up its own digest only. */
  async ifFree<T>(digest: string, work: () => Promise<T>): Promise<T | undefined> {
    return this.tails.has(digest) ? undefined : this.run(digest, work);
  }
}

/** One request's view of the serve fence: checks before each write, and says `unknown` once any write
 *  of the request has started (E18). */
function writeFence(scope: ServeScope, ctx: EpServeContext) {
  let wrote = false;
  const check = liveArtifactCheck(ctx);
  const mark = (what: string) => { scope.fence.check(scope.generation, what, wrote ? "unknown" : "not-executed"); wrote = true; };
  return {
    /** Run `run`, whose refusals say `not-executed` of themselves: after a write of this request they say `unknown`. */
    refusals: <T>(run: () => Promise<T>) => run().catch((e: unknown) => {
      throw wrote && e instanceof EpEnvelopeError && e.outcome === "not-executed" ? new EpEnvelopeError(e.code, e.message, e.details, "unknown") : e;
    }),
    guard: (what: string) => check && !wrote ? check().then(() => mark(what)) : mark(what),
    leaseWrite: mark,
    reply: (what: string) => scope.fence.check(scope.generation, what, wrote ? "unknown" : "not-executed"),
    wrote: () => wrote,
  };
}

/** What the handlers need from the bound endpoint: the installed stores, the caller fence and read
 *  gate, and the delivery connection's chat read. */
export interface VerbDeps {
  space: string;
  stores: () => { index: ArtifactIndex; objects: ArtifactStoreSpace } | undefined;
  /** The attachment rows on a connection that may list them. The one behind `stores` reads only a key it knows. */
  scan?: () => IndexRows | undefined;
  /** The caller's live lifecycle (S5): refuses unless the ACL row for the caller's alias is this uid. */
  fenceCaller: (caller: EpCaller, command: string) => Promise<Caller>;
  /** The channel read gate (S7), run before any digest-dependent branch. */
  mayReadChannel: (caller: EpCaller, channel: string, command: string) => Promise<void>;
  /** Hosted mediated reads prove the exact broker-attributed admission on each release. */
  authorizeChannelRead?: (context: EpServeContext, channel: string, guard: () => void) => Promise<boolean>;
  readChatEntry: (seq: number) => Promise<ChatEntryForConfirm | undefined>;
  /** The lifecycle that `peer` runs now, by the row the caller fence reads, or undefined when it runs none. */
  liveLifecycle: (peer: { owner: string; actor: string }, command: string) => Promise<string | undefined>;
  locks: DigestLocks;
  /** Admits an upload under the space's storage limits, and runs its begin, which charges the upload before
   *  it first waits. Absent: no limit. */
  admit?: <T>(caller: Caller, digest: string, size: number, begin: () => Promise<T>) => Promise<T>;
  /** The direct path's handles when the installed store takes bytes directly (SPEC 13.23 rev 3). */
  direct?: () => DirectDeps | undefined;
  readWork?: import("@cotal-ai/core").ReadRulesWork;
  now?: () => number;
  /** The most bytes of uploads held in memory until their commits, for all callers together. Absent: {@link ARTIFACT_MAX_BYTES}. */
  heldBytes?: number;
  /** Ordered test barriers: awaited at the named point of a real handler, so a cell holds a verb there
   *  and drives the sweep or a quiesce against it. Absent in a running daemon. */
  hold?: (point: "commit-locked" | "confirm-locked" | "fetch-gated" | "fetch-read") => Promise<void>;
}

/** The one answer for a ref that opens nothing for the caller: unknown, someone else's, withdrawn or lapsed. */
const SHARE_CLOSED = "nothing is shared with you under that ref";

/** The one answer for a digest alone that opens nothing for the caller, whatever the reason. */
const DIGEST_CLOSED = "nothing is shared with you under that digest";

/** The most records of a digest's shares that one lookup reads. */
export const SHARE_LOOKUP_MAX = 1000;

/** The one answer of `share` for a file that the caller does not hold, whatever stands under its ref. */
const notYourFile = () => notExecuted("permission-denied", "share: not authorized for that file");

/** A file of the caller's that the sweep is about to remove or to keep. */
const beingRemoved = (command: string) => notExecuted("unavailable", `${command}: the server is deciding whether to remove that file, which nothing uses; ask again in some minutes, or upload it again`);

/** A file that a caller holds: its possession row, and the stored object that row counts for. */
interface Held {
  possession: Exclude<Awaited<ReturnType<ArtifactIndex["readPossession"]>>, "taken" | undefined>;
  record: NonNullable<Awaited<ReturnType<ArtifactStoreSpace["stat"]>>>;
}

/** `share` for a recipient that has no live lifecycle, or not the one named. */
const notRunning = () => notExecuted("failed-precondition", "share: that agent does not run as that lifecycle now; nothing was shared now");

const same = (a: Caller, b: Caller) => a.owner === b.owner && a.actor === b.actor && a.uid === b.uid;

/** Which end of a share `caller` is: the exact lifecycle, never another one of the same agent. */
function endOf(row: AttachmentRow, caller: Caller): "from" | "to" | undefined {
  if (row.share === undefined) return undefined;
  if (same(row.share.to, caller)) return "to";
  return same({ ...row.share.from, uid: row.confirmerLifecycleUid }, caller) ? "from" : undefined;
}

/** Whether the share `row` stands at `now` with `caller` as one of its ends. Its bytes are judged apart from this. */
const standsFor = (row: AttachmentRow, caller: Caller, now: number): boolean => endOf(row, caller) !== undefined && row.state === "attached" && row.expiresAt > now;

/** Run one handler, and fence its REFUSALS at the reply boundary as its successes are fenced (E18): a
 *  handler whose generation ended while it ran answers `unavailable` instead of a stale answer such as
 *  `unknown digest`. The fence refusal keeps `not-executed` only when the handler's own refusal said
 *  so; any other refusal may follow a landed write, so it says `unknown`. */
export function fenceRefusals<T>(scope: ServeScope, run: () => Promise<T>): Promise<T> {
  return run().catch((e: unknown) => {
    scope.fence.check(scope.generation, "the refusal reply", e instanceof EpEnvelopeError && e.outcome === "not-executed" ? "not-executed" : "unknown");
    throw e;
  });
}

/** Prepare the native read's last authority check after the reply has been built and validated. */
export function nativeArtifactBeforeReply(scope: ServeScope, ctx: EpServeContext, command: string, check: () => Promise<void>): void {
  if (!ctx.beforeReply) throw notExecuted("unavailable", `${command}: the read ACL cannot be verified before reply; retry`);
  ctx.beforeReply(async () => {
    await fenceRefusals(scope, check);
    return () => scope.fence.check(scope.generation, `${command}: the reply`, "not-executed");
  });
}

type HandlerFactory<O> = (scope: ServeScope) => (sctx: EpServeContext) => Promise<O>;
const fenced = <O>(raw: HandlerFactory<O>): HandlerFactory<O> => (scope) => (sctx) => fenceRefusals(scope, () => raw(scope)(sctx));

/** Builds the handlers for one serving generation. Staged uploads outlive a generation: they are only
 *  ever committed under the generation the commit request arrives on. */
export class ArtifactVerbs {
  readonly staging = new StagingLedger();
  /** One lookup by a digest alone at a time for each caller. */
  private readonly lookups = new DigestLocks();
  constructor(private readonly deps: VerbDeps) {
    // Every handler's refusals pass the serve fence at the reply boundary (E18).
    this.putBegin = fenced(this.putBegin);
    this.putChunk = fenced(this.putChunk);
    this.putCommit = fenced(this.putCommit);
    this.fetchBegin = fenced(this.fetchBegin);
    this.fetchChunk = fenced(this.fetchChunk);
    this.confirmAttach = fenced(this.confirmAttach);
    this.pin = fenced(this.pin);
    this.share = fenced(this.share);
    this.unshare = fenced(this.unshare);
  }

  private now(): number { return this.deps.now?.() ?? Date.now(); }

  private stores(command: string) {
    const s = this.deps.stores();
    if (s === undefined) throw notExecuted("unavailable", `${command}: the artifacts store connection is not open; retry`);
    return s;
  }

  /** On a direct store, refuses while the generation marker does not show that the index is its own. */
  private async owned(command: string): Promise<void> {
    const direct = this.deps.direct?.();
    if (direct !== undefined) await ownedGeneration(direct.index, command);
  }

  /** Drop every staged upload (the endpoint is closing). */
  dropStaged(): void {
    this.staging.dropAll();
  }

  /** A verified rights refusal ends only the caller's own open upload. */
  discardStaged(scope: ServeScope, ctx: EpServeContext): void {
    const { uploadId } = ctx.request.args as unknown as ArtifactsPutCommitInput;
    if (this.staging.own(uploadId, ctx.subject.caller) === undefined) return;
    scope.fence.check(scope.generation, "discarding the refused upload");
    this.staging.drop(uploadId);
  }

  putBegin = (scope: ServeScope) => async (sctx: EpServeContext): Promise<ArtifactsPutBeginOutput> => {
    const caller = await this.deps.fenceCaller(sctx.subject.caller, "put-begin");
    const args = sctx.request.args as unknown as ArtifactsPutBeginInput;
    if (args.size === 0) throw notExecuted("bad-request", "put-begin: an artifact holds at least one byte; nothing was staged");
    const { objects } = this.stores("put-begin");
    const direct = this.deps.direct?.();
    const mayHold = this.deps.heldBytes ?? ARTIFACT_MAX_BYTES;
    if (direct === undefined && objects.uploads === undefined && args.size > mayHold) throw notExecuted("resource-exhausted", `put-begin: ${args.size} bytes is over the ${mayHold}-byte artifact limit; nothing was staged`);
    const tooSmall = objects.admits(args.size);
    if (tooSmall !== undefined) throw notExecuted("resource-exhausted", `put-begin: ${tooSmall}; nothing was staged`);
    if (direct !== undefined) directPutChecks(args, sctx.replyFits !== undefined);
    const begin = async (): Promise<ArtifactsPutBeginOutput> => {
      const check = liveArtifactCheck(sctx);
      if (direct !== undefined) {
        const fence = writeFence(scope, sctx);
        const notAfter = scope.deadlineRequired || direct.objects.direct.supportsUploadLinkDeadline ? scope.expiresAt : undefined;
        const result = await fence.refusals(() => directPutBegin(direct, caller, args, fence.guard, fence.reply,
          (v) => sctx.replyFits!(v, FETCH_REPLY_CEILING), { checkAccess: check, notAfter }));
        if (result.upload) this.deps.readWork?.link(result.upload.expiresAt);
        return result;
      }
      if (check) await check();
      // Without a direct store an upload is held in this process until its commit while all held ones together fit,
      // and goes to the store block by block when they don't. The staging bound is checked and charged in one step.
      const streamed = this.staging.heldBytes() + args.size > mayHold;
      if (streamed && objects.uploads === undefined) throw notExecuted("resource-exhausted", "put-begin: the uploads under way take all the memory for them; nothing was staged, try again later");
      const over = this.staging.refusal(caller, args.size, streamed);
      if (over !== undefined) throw notExecuted("resource-exhausted", `put-begin: ${over}`);
      scope.fence.check(scope.generation, "staging the upload");
      const uploadId = randomBytes(16).toString("hex");
      this.staging.begin(uploadId, { caller, name: args.name, mediaType: args.mediaType, size: args.size, digest: args.digest, blockBytes: objects.blockBytes }, streamed ? scope.incarnation : undefined);
      return { uploadId };
    };
    return this.deps.admit === undefined ? begin() : this.deps.admit(caller, args.digest, args.size, begin);
  };

  putChunk = (scope: ServeScope) => async (sctx: EpServeContext): Promise<ArtifactsPutChunkOutput> => {
    const caller = await this.deps.fenceCaller(sctx.subject.caller, "put-chunk");
    const args = sctx.request.args as unknown as ArtifactsPutChunkInput;
    if (this.deps.direct?.() !== undefined) throw notExecuted("failed-precondition", DIRECT.noChunks);
    const check = liveArtifactCheck(sctx);
    if (check) await check();
    const own = (): StagedUpload => {
      const found = this.staging.own(args.uploadId, caller);
      if (found === undefined) throw notExecuted("not-found", `put-chunk: no upload ${args.uploadId} is staged for you; begin a new one`);
      return found;
    };
    const bytes = Buffer.from(args.data, "base64");
    // Fenced before anything touches the upload: a stale handler neither appends to it nor ends it, and takes no
    // part of its window (E18).
    const fence = writeFence(scope, sctx);
    fence.reply("staging the chunk");
    const found = own();
    this.staging.under(found, scope.incarnation);
    const ready = this.staging.ready(found, bytes.byteLength, (block) => this.holdsBlock("put-chunk", found, block));
    if (ready !== undefined) {
      await ready;
      if (check) await check();
      fence.reply("staging the chunk");
    }
    const s = own();
    if (s.streamed?.failure !== undefined) {
      this.staging.drop(args.uploadId);
      throw notExecuted("unavailable", "put-chunk: the store does not have every chunk sent before this one; the upload is dead, begin a new one");
    }
    // A failed chunk ends the upload and says so: there is no resume (plan section 8).
    const refused = this.staging.appendRefusal(s, args.seq, bytes, ARTIFACT_CHUNK_MAX);
    if (refused !== undefined) {
      this.staging.drop(args.uploadId);
      const why: Record<AppendRefusal, string> = {
        "out-of-order": `expected chunk ${s.nextSeq}, got ${args.seq}`,
        "empty": "the chunk carries no byte, so the upload makes no progress",
        "too-large": `the chunk would take the upload past its declared ${s.size} bytes (or over ${ARTIFACT_CHUNK_MAX} per chunk)`,
        "too-fast": `the store has yet to take ${STREAM_WINDOW_BYTES} bytes sent before; send a chunk after the answer to the one before it`,
      };
      throw notExecuted("failed-precondition", `put-chunk: ${why[refused]}; the upload is dead, begin a new one`);
    }
    const full = this.staging.append(s, bytes), received = s.received;
    if (s.streamed !== undefined && full.length > 0) {
      try {
        await this.staging.write(s, full, async (block) => {
          // A later right cut refuses the next chunk; this chunk passed its check above.
          await this.writeBlock(s, block, fence.leaseWrite);
          // Another files service may have removed the blocks before this one by the time it landed.
          fence.reply("the landing of a block");
        });
        fence.reply("the chunk's reply");
      } catch (e) {
        this.staging.drop(args.uploadId);
        // The blocks of this chunk are the request's writes: once one was sent, it may have landed.
        throw new EpEnvelopeError("unavailable", `put-chunk: the store did not take the bytes (${(e as Error).message}); the upload is dead, begin a new one`,
          undefined, fence.wrote() ? "unknown" : "not-executed");
      }
    }
    return { received };
  };

  /** Write one block of a streamed upload to the store. */
  private async writeBlock(s: StagedUpload, block: StreamedBlock, guard: ArtifactStoreGuard): Promise<void> {
    const { uploads } = this.stores("put-chunk").objects;
    if (uploads === undefined) throw notExecuted("unavailable", "the space's store changed during the upload");
    await uploads.putBlock(s.digest, s.id, block.index, block.bytes, guard, s.endsAt);
  }

  /** Whether the store still has block `index` of a streamed upload. No answer refuses, and leaves the upload as it is. */
  private async holdsBlock(command: string, s: StagedUpload, index: number): Promise<boolean> {
    const { uploads } = this.stores(command).objects;
    if (uploads === undefined) throw notExecuted("unavailable", `${command}: the space's store changed during the upload`);
    try { return await uploads.holdsBlock(s.digest, s.id, index); }
    catch (e) { throw notExecuted("unavailable", `${command}: the store does not say whether it still has what was sent before (${(e as Error).message}); retry`); }
  }

  /** The digest of a complete upload. Every block of a streamed one is in the store after this. */
  private async settleBytes(s: StagedUpload): Promise<string> {
    if (s.streamed === undefined) {
      const hash = createHash("sha256");
      for (const b of stagedBlocks(s)) hash.update(b);
      return `sha256:${hash.digest("hex")}`;
    }
    if (!await this.staging.landed(s.streamed)) throw notExecuted("failed-precondition", "put-commit: the store did not take every block of the upload; nothing was committed");
    return `sha256:${s.streamed.hash.copy().digest("hex")}`;
  }

  putCommit = (scope: ServeScope) => async (sctx: EpServeContext): Promise<ArtifactsPutCommitOutput> => {
    const caller = await this.deps.fenceCaller(sctx.subject.caller, "put-commit");
    const args = sctx.request.args as unknown as ArtifactsPutCommitInput;
    const direct = this.deps.direct?.();
    if (direct !== undefined) {
      const fence = writeFence(scope, sctx);
      const checkIntent = liveArtifactCheck(sctx);
      const out = await fence.refusals(() => directPutCommit(direct, caller, args.uploadId, fence.guard,
        (d, work) => this.deps.locks.run(d, work), checkIntent ? { checkIntent, lease: fence.leaseWrite } : undefined));
      fence.reply("the commit reply");
      return out;
    }
    if (this.staging.own(args.uploadId, caller) === undefined)
      throw notExecuted("not-found", `put-commit: no upload ${args.uploadId} is staged for you; begin a new one`);
    const fence = writeFence(scope, sctx);
    // Fenced before the upload is taken, and a fence refusal raised before any write puts the same
    // upload back, so a stale handler never consumes what the next generation should commit (E18).
    scope.fence.check(scope.generation, "taking the upload for commit");
    // The upload stays charged until this settles (E20).
    const committed = await this.staging.commit(args.uploadId, async (s) => {
      this.staging.under(s, scope.incarnation);
      if (s.received !== s.size)
        throw notExecuted("failed-precondition", `put-commit: ${s.received} of the declared ${s.size} bytes arrived; nothing was committed`);
      // Hash before the commit record is written (S2): it is only ever written for bytes this service hashed
      // to the digest the caller declared.
      const digest = await this.settleBytes(s);
      if (digest !== s.digest) throw notExecuted("failed-precondition", `put-commit: the bytes hash to ${digest}, not the declared ${s.digest}; nothing was committed`);
      const { index, objects } = this.stores("put-commit");
      await this.deps.locks.run(digest, async () => {
        await this.deps.hold?.("commit-locked");
        // The generation first: a lease lost while this commit waited for the digest is a fence
        // refusal, which keeps the upload, never a storage refusal, which would release it (E18).
        scope.fence.check(scope.generation, "the commit's storage check");
        // The limit for THIS artifact, read again right before the reservation: it can have dropped
        // since put-begin, or while this commit waited for the digest (E23).
        const tooSmall = objects.admits(s.size);
        if (tooSmall !== undefined) throw notExecuted("resource-exhausted", `put-commit: ${tooSmall}; nothing was committed`);
        if (s.streamed !== undefined && objects.uploads === undefined)
          throw notExecuted("failed-precondition", "put-commit: the space's store changed during the upload; nothing was committed");
        for (const last of s.streamed?.before ?? [])
          if (!await this.holdsBlock("put-commit", s, last))
            throw notExecuted("failed-precondition", "put-commit: blocks sent earlier were removed while another files service held the space; nothing was committed, begin a new upload");
        // Commit order (plan section 6): reservation, chunks, meta, possession. A blob is never visible
        // to the sweep without a live reservation in front of it.
        const reservationId = randomUUID();
        await index.writeReservation(digest, caller, { deadline: this.now() + ARTIFACT_RESERVATION_TTL_MS, reservationId }, fence.guard);
        const record = { digest, name: s.name, mediaType: s.mediaType };
        const meta = s.streamed === undefined
          ? await objects.put(record, stagedBlocks(s), fence.leaseWrite)
          : await objects.uploads!.keep({ ...record, size: s.size, blocks: s.streamed.written }, s.id, fence.leaseWrite);
        await index.writePossession(digest, caller, { size: meta.size, name: s.name, mediaType: s.mediaType, committedAt: this.now(), reservationId }, fence.guard);
      }).catch((e: unknown) => {
        // Any other error before the first write left nothing behind, whatever failed (the index stream, the store, a lock), so the upload stays.
        if (fence.wrote() || e instanceof EpEnvelopeError) throw e;
        throw notExecuted("unavailable", `put-commit: the commit failed before anything was written (${(e as Error).message}); retry`);
      });
      return { digest, size: s.size };
    }, (e) => e instanceof EpEnvelopeError && e.code === "unavailable" && e.outcome === "not-executed");
    fence.reply("the commit reply");
    return committed;
  };

  /** Fetch's gate and digest answer, re-run on every chunk (S7). Returns the attachment's metadata. */
  private async fetchGate(scope: ServeScope, sctx: EpServeContext, command: string, digest: string, from: ArtifactsFetchFrom) {
    if ("ref" in from) return this.shareGate(scope, sctx, command, digest, from.ref);
    let channel: string;
    try { channel = concreteChannel(from.channel); } catch (e) { throw notExecuted("bad-request", `${command}: ${(e as Error).message}`); }
    const caller = sctx.subject.caller;
    await this.deps.fenceCaller(caller, command);
    // The read gate first: nothing digest-dependent is read before it.
    if (!liveArtifactCheck(sctx) && !await this.deps.authorizeChannelRead?.(sctx, channel, () => scope.fence.check(scope.generation, `${command}: release`))) {
      await this.deps.mayReadChannel(caller, channel, command);
      if (this.deps.readWork) nativeArtifactBeforeReply(scope, sctx, command, async () => {
        await this.deps.fenceCaller(caller, command);
        await this.deps.mayReadChannel(caller, channel, command);
      });
    }
    await this.deps.hold?.("fetch-gated");
    const { index, objects } = this.stores(command);
    await this.owned(command);
    const row = await index.readAttachment(channel, digest);
    if (row === undefined) throw notExecuted("not-found", `${command}: ${FETCH_UNKNOWN}`);
    if (row.value.state !== "attached" || (!row.value.pinned && row.value.expiresAt <= this.now()))
      throw notExecuted("not-found", `${command}: ${FETCH_EXPIRED}`);
    const meta = await objects.stat(digest);
    // An attachment gives the stored object it was made for, never a later one under the same digest.
    const gone = () => notExecuted("not-found", `${command}: ${FETCH_EXPIRED}`);
    if (meta === undefined || row.value.objectEpoch !== meta.epoch) throw gone();
    return { row: row.value, meta, objects, gone };
  }

  /** The same for a share. Only the lifecycle that shared and the one it named open it, and every reason why it
   *  does not open is one answer. */
  private async shareGate(scope: ServeScope, sctx: EpServeContext, command: string, digest: string, ref: string) {
    const caller = await this.deps.fenceCaller(sctx.subject.caller, command);
    await this.deps.hold?.("fetch-gated");
    const at = this.stores(command);
    await this.owned(command);
    const gone = () => notExecuted("not-found", `${command}: ${SHARE_CLOSED}`);
    const open = await this.openShare(scope, sctx, at, caller, command, digest, ref, gone);
    if (open === undefined) throw gone();
    return open;
  }

  /** The share under `ref` as it opens for `caller` now, or undefined when it does not. */
  private async openShare(scope: ServeScope, sctx: EpServeContext, { index, objects }: { index: ArtifactIndex; objects: ArtifactStoreSpace }, caller: Caller, command: string, digest: string, ref: string, gone: () => EpEnvelopeError) {
    const row = await index.readAttachment(sharePlace(ref), digest);
    if (row === undefined || !standsFor(row.value, caller, this.now())) return undefined;
    const meta = await objects.stat(digest);
    if (meta === undefined || !madeFor(row.value, meta)) return undefined;
    if (liveArtifactCheck(sctx)) recheckFileResourceBeforeReply(sctx, async () => {
      const current = await index.readAttachment(sharePlace(ref), digest);
      if (!current || current.revision !== row.revision || current.value.state !== "attached" || current.value.expiresAt <= this.now()) throw gone();
    });
    else if (this.deps.readWork) nativeArtifactBeforeReply(scope, sctx, command, async () => {
      // Check the share first, but let a caller refusal win, as it does at entry.
      const current = await index.readAttachment(sharePlace(ref), digest).then(result => ({ result }), error => ({ error }));
      await this.deps.fenceCaller(sctx.subject.caller, command);
      if ("error" in current) throw current.error;
      const { result } = current;
      if (!result || result.revision !== row.revision || !standsFor(result.value, caller, this.now())) throw gone();
    });
    return { row: row.value, meta, objects, gone };
  }

  /** What a digest alone opens: of the shares that open for the caller the one that lapses last, and of equal ones the
   *  one with the lowest ref, so that asked again it is the same. The scan only names candidates. Each is then
   *  read and judged as a fetch with its ref is, so one that ended since is passed over. */
  private async digestGate(scope: ServeScope, sctx: EpServeContext, command: string, digest: string) {
    const caller = await this.deps.fenceCaller(sctx.subject.caller, command);
    await this.deps.hold?.("fetch-gated");
    const at = this.stores(command), rows = this.deps.scan?.();
    if (rows === undefined) throw notExecuted("unavailable", `${command}: the artifacts store connection is not open; retry`);
    await this.owned(command);
    const shares = await this.lookups.run(`${caller.owner}.${caller.actor}.${caller.uid}`, () => {
      scope.fence.check(scope.generation, "the share lookup");
      return sharesOf(rows, digest, SHARE_LOOKUP_MAX);
    }).catch((e: unknown) => {
      throw e instanceof TooManyIndexRows ? notExecuted("unavailable", `${command}: that file was shared too often to look yours up by its digest; ask again with the file's ref`) : e;
    });
    const gone = () => notExecuted("not-found", `${command}: ${DIGEST_CLOSED}`);
    const mine = shares.filter(({ row }) => standsFor(row, caller, this.now()));
    const meta = mine.length === 0 ? undefined : await at.objects.stat(digest);
    if (meta === undefined) throw gone();
    const fitting = mine.filter(({ row }) => madeFor(row, meta)).sort((a, b) => b.row.expiresAt - a.row.expiresAt || (a.ref < b.ref ? -1 : 1));
    for (const { ref } of fitting) {
      const open = await this.openShare(scope, sctx, at, caller, command, digest, ref, gone);
      if (open !== undefined) return { ...open, ref };
    }
    throw gone();
  }

  fetchBegin = (scope: ServeScope) => async (sctx: EpServeContext): Promise<ArtifactsFetchBeginOutput> => {
    const { digest, channel, ref }: { digest: string; channel?: string; ref?: string } = sctx.request.args as unknown as ArtifactsFetchBeginInput;
    const from = ref !== undefined ? { ref } : channel !== undefined ? { channel } : undefined;
    const found = from === undefined ? await this.digestGate(scope, sctx, "fetch-begin", digest) : undefined;
    const { row, meta } = found ?? await this.fetchGate(scope, sctx, "fetch-begin", digest, from!);
    scope.fence.check(scope.generation, "the fetch-begin reply");
    return { name: row.name, mediaType: row.mediaType, size: meta.size, ...(found === undefined ? {} : { ref: found.ref }) };
  };

  fetchChunk = (scope: ServeScope) => async (sctx: EpServeContext): Promise<ArtifactsFetchChunkReply> => {
    const args = sctx.request.args as unknown as ArtifactsFetchChunkInput;
    const { row, meta, objects, gone } = await this.fetchGate(scope, sctx, "fetch-chunk", args.digest, args);
    const direct = this.deps.direct?.();
    if (direct !== undefined) {
      const notAfter = scope.deadlineRequired || direct.objects.direct.supportsRangeLinkDeadline ? scope.expiresAt : undefined;
      const { readWork } = this.deps;
      return directFetchChunk(direct, meta as DirectRecord, args as { offset: number; accept?: string[] },
        (what) => scope.fence.check(scope.generation, what), sctx.replyFits ? (v) => sctx.replyFits!(v, FETCH_REPLY_CEILING) : undefined, notAfter,
        readWork && (expiresAt => readWork.link(expiresAt)));
    }
    if (args.offset > meta.size) throw notExecuted("bad-request", `fetch-chunk: offset ${args.offset} is past the ${meta.size}-byte artifact`);
    if (!sctx.replyFits) throw notExecuted("unavailable", "fetch-chunk: this serving connection cannot measure a reply, so no chunk is sent");
    const fits = sctx.replyFits;
    await this.deps.hold?.("fetch-read");
    const collected = await collectChunk(objects, meta, args.offset, fits, gone);
    // The chunks are read by digest. While the record is still the one the share was made for, they were its own.
    if (row.share !== undefined && !madeFor(row, await objects.stat(args.digest) ?? {})) throw gone();
    scope.fence.check(scope.generation, "the chunk reply");
    const complete = args.offset + collected.byteLength >= meta.size;
    return { data: collected.toString("base64"), complete };
  };

  confirmAttach = (scope: ServeScope) => async (sctx: EpServeContext): Promise<Record<string, never>> => {
    const args = sctx.request.args as unknown as ArtifactsConfirmAttachInput;
    let channel: string;
    try { channel = concreteChannel(args.channel); } catch { throw confirmRefused(); }
    let caller: Caller;
    try { caller = await this.deps.fenceCaller(sctx.subject.caller, "confirm-attach"); }
    catch (e) {
      // The two refusals a caller can act on keep their own names; every other one collapses.
      if (e instanceof EpEnvelopeError && (e.code === "unavailable" || e.code === "failed-precondition")) throw e;
      throw confirmRefused();
    }
    const entry = await this.deps.readChatEntry(args.seq);
    const sender = principalKey(caller.owner, caller.actor).key;
    if (entry === undefined || entry.subject.sender !== sender || entry.subject.rest !== channel || !entry.artifactDigests.includes(args.digest) ||
      (liveArtifactCheck(sctx) && entry.mediatedLifecycleUid !== caller.uid))
      throw confirmRefused();
    const fence = writeFence(scope, sctx);
    await fence.refusals(() => this.locked("confirm-attach", args.digest, async () =>
      this.attach("confirm-attach", caller, args.digest, channel, await this.possessed("confirm-attach", caller, args.digest, confirmRefused), confirmRefused, fence.guard)));
    fence.reply("the confirm reply");
    return {};
  };

  /** Run `work` once every earlier work for `digest` is done, while this daemon still owns its store. */
  private locked<T>(command: string, digest: string, work: () => Promise<T>): Promise<T> {
    return this.deps.locks.run(digest, async () => {
      await this.deps.hold?.("confirm-locked");
      await this.owned(command);
      return work();
    });
  }

  /** The caller's possession of `digest` and the stored object it counts for. Throws `refused` without both. */
  private async possessed(command: string, caller: Caller, digest: string, refused: () => EpEnvelopeError): Promise<Held> {
    const { index, objects } = this.stores(command);
    const possession = await index.readPossession(digest, caller);
    if (possession === "taken") throw beingRemoved(command);
    if (possession === undefined) throw refused();
    // No attachment is ever created for swept bytes (plan section 6).
    const record = await objects.stat(digest);
    if (record === undefined) throw refused();
    // On a direct store a possession counts only at the kept object's epoch.
    if (record.epoch !== undefined && (possession.value as { pointerEpoch?: string }).pointerEpoch !== record.epoch) throw refused();
    return { possession, record };
  }

  /** Attach `digest`, which the caller possesses with live bytes (`held`), at `place`: what a channel and a share
   *  have in common. Run under the digest's lock. Answers when the attachment lapses, or undefined when something
   *  stood there already. `sharing` says who a share is between, or refuses it. It is asked last. */
  private async attach(command: string, caller: Caller, digest: string, place: string, { possession, record }: Held, refused: () => EpEnvelopeError, guard: WriteGuard, sharing?: () => Promise<ShareEnds>): Promise<number | undefined> {
    const { index, objects } = this.stores(command);
    const share = await sharing?.();
    const now = this.now(), expiresAt = now + ARTIFACT_ATTACHMENT_TTL_MS;
    const inserted = await index.attachIfAbsent(place, digest, {
      state: "attached", confirmerLifecycleUid: caller.uid, name: possession.value.name, mediaType: possession.value.mediaType,
      size: possession.value.size, createdAt: now, expiresAt, pinned: false, reservationId: possession.value.reservationId,
      ...(record.epoch === undefined ? {} : { objectEpoch: record.epoch }),
      ...(share === undefined ? {} : { share, ...(record.epoch === undefined ? { commitId: record.commitId } : {}) }),
    }, guard);
    // Re-read possession after the insert, and roll back only an insert of our own (S19). On a direct
    // store removal claims the kept pointer before it deletes possession, so the pointer is read again
    // too: a claim that landed meanwhile, on any daemon, rolls the insert back.
    if (inserted !== undefined) {
      const after = await index.readPossession(digest, caller);
      const held = after === undefined || after === "taken" ? undefined : after.value as { pointerEpoch?: string };
      const stillKept = held !== undefined && (record.epoch !== undefined
        ? held.pointerEpoch === record.epoch && (await objects.stat(digest))?.epoch === record.epoch
        : share === undefined || (await objects.stat(digest))?.commitId === record.commitId);
      if (!stillKept) {
        await index.rollbackAttach(place, digest, inserted, guard);
        throw after === "taken" ? beingRemoved(command) : refused();
      }
    } else if (share !== undefined) return undefined;
    // A share, and a direct store's confirm, consume only the reservation of the possession that
    // authorized them, at the revision read; a newer re-put's hold is another revision and stays.
    if (record.epoch !== undefined || share !== undefined) await index.consumeReservation(digest, caller, possession.value.reservationId, record.epoch, guard);
    else await index.deleteReservation(digest, caller, guard);
    return inserted === undefined ? undefined : expiresAt;
  }

  /** The caller's share that stands under `ref` and `digest`: when it lapses, or undefined when nothing is stored
   *  there. Refuses when what is stored is another share, one that has ended or was made for another object than
   *  the one kept now, or no row of this service. The recipient is read again, so a share with an earlier run of it
   *  is another one. */
  private async standing(index: ArtifactIndex, caller: Caller, { ref, digest, to }: ArtifactsShareInput): Promise<number | undefined> {
    const other = () => notExecuted("conflict", "share: that ref names a share between other agents, or other runs of them; use a new ref");
    const ended = () => notExecuted("failed-precondition", "share: the share under that ref has ended; use a new ref");
    const read = async () => {
      const row = await index.readShare(sharePlace(ref), digest);
      if (row === undefined) return undefined;
      if (row === "refused") throw notExecuted("failed-precondition", "share: what is stored under that ref cannot be read; use a new ref");
      if (row.share === undefined || !same({ ...row.share.from, uid: row.confirmerLifecycleUid }, caller)) throw other();
      const { record } = await this.possessed("share", caller, digest, notYourFile);
      if (row.state !== "attached" || row.expiresAt <= this.now() || !madeFor(row, record)) throw ended();
      return { expiresAt: row.expiresAt, share: row.share };
    };
    if (await read() === undefined) return undefined;
    const uid = await this.deps.liveLifecycle({ owner: to.owner, actor: to.actor }, "share");
    // All of it is read again: that took time, and another daemon may have ended the share or begun to remove the file.
    const row = await read();
    if (row === undefined) throw ended();
    if (uid === undefined) throw notRunning();
    if (uid !== (to.lifecycleUid ?? uid) || !same(row.share.to, { owner: to.owner, actor: to.actor, uid })) throw other();
    return row.expiresAt;
  }

  /** The ends of a share asked for now. Refuses a recipient that does not run, or not as the lifecycle named. */
  private async shareEnds({ owner, actor }: Caller, to: ArtifactsShareInput["to"]): Promise<ShareEnds> {
    const uid = await this.deps.liveLifecycle({ owner: to.owner, actor: to.actor }, "share");
    if (uid === undefined || uid !== (to.lifecycleUid ?? uid)) throw notRunning();
    return { from: { owner, actor }, to: { owner: to.owner, actor: to.actor, uid } };
  }

  /** Give one file to one agent's lifecycle, under the caller's `ref`. Asked for again, a share that stands
   *  answers as before. Nothing is begun once the request's own limit has passed since it arrived: nobody waits
   *  for the answer then, and a caller that got none knows how long a share can still come. */
  share = (scope: ServeScope) => async (sctx: EpServeContext): Promise<ArtifactsShareOutput> => {
    const args = sctx.request.args as unknown as ArtifactsShareInput;
    const caller = await this.deps.fenceCaller(sctx.subject.caller, "share");
    const { index } = this.stores("share");
    const fence = writeFence(scope, sctx), limit = (sctx.receivedAtMonotonicMs ?? performance.now()) + (sctx.request.deadlineMs ?? Infinity);
    // A share whose first write has gone out is finished, however late it is.
    const inTime = () => {
      if (!fence.wrote() && performance.now() >= limit) throw notExecuted("deadline-exceeded", "share: the request's time was up before the file could be shared; nothing was shared");
    };
    const expiresAt = await fence.refusals(() => this.locked("share", args.digest, async () => {
      inTime();
      // First, so a caller without the file never learns what stands under a ref.
      const held = await this.possessed("share", caller, args.digest, notYourFile);
      // A share is for one stored object, so the store has to name it.
      if (held.record.epoch === undefined && held.record.commitId === undefined)
        throw notExecuted("failed-precondition", "share: this space's store cannot tell a stored file from a later one with the same content, so files cannot be shared here; nothing was shared");
      return await this.standing(index, caller, args)
        ?? await this.attach("share", caller, args.digest, sharePlace(args.ref), held, notYourFile, (what) => { inTime(); return fence.guard(what); }, () => this.shareEnds(caller, args.to))
        // Another daemon wrote there meanwhile: its share answers.
        ?? await this.standing(index, caller, args);
    }));
    if (expiresAt === undefined) throw new EpEnvelopeError("unavailable", "share: the share changed underneath this request; ask again with the same ref", undefined, "unknown");
    fence.reply("the share reply");
    return { expiresAt };
  };

  /** End a share, for either of its two ends. Nothing opens it from here on. */
  unshare = (scope: ServeScope) => async (sctx: EpServeContext): Promise<Record<string, never>> => {
    const args = sctx.request.args as unknown as ArtifactsUnshareInput;
    const caller = await this.deps.fenceCaller(sctx.subject.caller, "unshare");
    const { index } = this.stores("unshare");
    const fence = writeFence(scope, sctx);
    await this.locked("unshare", args.digest, async () => {
      const place = sharePlace(args.ref);
      // Only for the clean-up below, which the sweep does where this fails.
      const indexed = await index.indexRowAt(place, args.digest).catch(() => undefined);
      const row = await index.readAttachment(place, args.digest);
      if (row === undefined || endOf(row.value, caller) === undefined) throw notExecuted("not-found", `unshare: ${SHARE_CLOSED}`);
      if (row.value.state === "attached") await index.end(place, args.digest, row, this.now(), fence.guard);
      // Also when the share had ended: the request that ended it may have stopped before this. The share is over
      // whether or not this works, and the sweep does it again.
      await index.dropIndexRow(place, args.digest, indexed, () => fence.guard("the ended share's index row")).catch(error => {
        if (error instanceof EpEnvelopeError && liveArtifactCheck(sctx)) throw error;
      });
    });
    fence.reply("the unshare reply");
    return {};
  };

  pin = (scope: ServeScope) => async (sctx: EpServeContext): Promise<Record<string, never>> => {
    const args = sctx.request.args as unknown as ArtifactsPinInput;
    let channel: string;
    try { channel = concreteChannel(args.channel); } catch (e) { throw notExecuted("bad-request", `pin: ${(e as Error).message}`); }
    const caller = await this.deps.fenceCaller(sctx.subject.caller, "pin");
    const refused = () => notExecuted("permission-denied", "pin: not authorized for that artifact");
    const { index } = this.stores("pin");
    const fence = writeFence(scope, sctx);
    await this.deps.locks.run(args.digest, async () => {
      await this.owned("pin");
      const row = await index.readAttachment(channel, args.digest);
      if (row === undefined || row.value.state !== "attached") throw refused();
      // Possession at the live lifecycle, or the caller is the lifecycle that confirmed this attachment.
      // On a direct store a possession counts only at the kept object's epoch.
      const epoch = this.deps.direct?.() !== undefined ? (await this.stores("pin").objects.stat(args.digest))?.epoch : undefined;
      if (row.value.objectEpoch !== epoch) throw refused();
      const p = await index.readPossession(args.digest, caller);
      const possessed = p !== undefined && p !== "taken" && (epoch === undefined ? this.deps.direct?.() === undefined : (p.value as { pointerEpoch?: string }).pointerEpoch === epoch);
      const holds = possessed || row.value.confirmerLifecycleUid === caller.uid;
      if (!holds) throw p === "taken" ? beingRemoved("pin") : refused();
      await index.pin(channel, args.digest, row, fence.guard);
    });
    fence.reply("the pin reply");
    return {};
  };
}

/** The bytes one `fetch-chunk` reply carries from `offset`: whole stored chunks while the ACTUAL reply
 *  still fits, or, when not even the rest of the first chunk fits, the largest prefix of it that does (a
 *  measured binary search), so every call makes progress or refuses by name. Stored chunks are fixed
 *  size, so the chunk holding `offset` is found without reading the ones before it. Each read asks the
 *  store for exactly one stored chunk's byte range, in stored-chunk order. `gone` is the answer when the bytes
 *  went away after the gate. */
async function collectChunk(
  objects: ArtifactStoreSpace,
  meta: { digest: string; size: number; blocks: number },
  offset: number,
  fits: (data: unknown, ceiling: number) => boolean,
  gone: () => EpEnvelopeError,
): Promise<Buffer> {
  const read = async (j: number, stride: number) => {
    const from = j * stride, length = Math.min(stride, meta.size - from);
    const c = await objects.read(meta.digest, from, length);
    if (c === undefined) throw gone();
    return c;
  };
  const stride = (await read(0, objects.blockBytes)).byteLength;
  const first = Math.min(Math.floor(offset / stride), Math.max(0, meta.blocks - 1));
  let collected = Buffer.alloc(0);
  for (let j = first; j < meta.blocks; j++) {
    const c = await read(j, stride);
    const from = j === first ? offset - first * stride : 0;
    const next = Buffer.concat([collected, Buffer.from(c.subarray(from))]);
    const done = offset + next.byteLength >= meta.size;
    // Two bounds: the contract caps one reply's data at one raw chunk, and the reply must fit the
    // broker's message as actually serialized.
    if (next.byteLength > ARTIFACT_CHUNK_MAX || !fits({ data: next.toString("base64"), complete: done }, FETCH_REPLY_CEILING)) {
      if (collected.byteLength === 0) {
        let lo = 0, hi = Math.min(c.byteLength - from, ARTIFACT_CHUNK_MAX);
        while (lo < hi) {
          const mid = Math.ceil((lo + hi) / 2);
          if (fits({ data: Buffer.from(c.subarray(from, from + mid)).toString("base64"), complete: false }, FETCH_REPLY_CEILING)) lo = mid; else hi = mid - 1;
        }
        if (lo === 0) throw notExecuted("failed-precondition", "fetch-chunk: not one byte fits the broker's message limit, so no chunk can be sent");
        collected = Buffer.from(c.subarray(from, from + lo));
      }
      break;
    }
    collected = next;
  }
  return collected;
}

/** The caller fence (S5) as a reusable function over the daemon's alias read. */
export async function fenceCallerWith(
  aclForAlias: (principal: string) => Promise<{ lifecycleUid: string; denied?: true } | undefined>,
  caller: EpCaller,
  command: string,
): Promise<Caller> {
  const refused = notExecuted("permission-denied", `${command}: not authorized`);
  let uid: string;
  try { uid = assertLifecycleToken(caller.uid, "lifecycleUid"); } catch { throw refused; }
  if (await lifecycleWith(aclForAlias, caller, command, "your alias") !== uid) throw refused;
  return { owner: caller.owner, actor: caller.actor, uid };
}

/** The lifecycle `who` runs now, from the daemon's alias read, or undefined when it runs none. */
export async function lifecycleWith(
  aclForAlias: (principal: string) => Promise<{ lifecycleUid: string; denied?: true } | undefined>,
  who: { owner: string; actor: string },
  command: string,
  alias = "that agent's alias",
): Promise<string | undefined> {
  try {
    const row = await aclForAlias(principalKey(who.owner, who.actor).key);
    return row?.denied ? undefined : row?.lifecycleUid;
  }
  catch (e) {
    if (e instanceof AmbiguousAclAlias) throw notExecuted("failed-precondition", `${command}: two live lifecycles hold ${alias}; an operator must retire one`);
    throw notExecuted("unavailable", `${command}: the read ACL is unreadable right now; retry`);
  }
}
