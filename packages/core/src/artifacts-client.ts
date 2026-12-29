/**
 * Client methods for the `artifacts` endpoint (A1, plan section 7): thin delegators over one endpoint's
 * `invokeService`. Server code lives in the delivery daemon; core holds the wire contract and this.
 *
 *  - `putArtifact` stages, sends and commits bytes, sizing every chunk inside the ACTUAL attempt that
 *    sends it (E6, E21): the envelope depends on the caller's names, the instance it binds, the deadline
 *    and a sequence that grows digits as the transfer proceeds, and a re-issue may change any of them,
 *    so the attempt measures its own frame. A call that cannot carry one raw byte under the broker's
 *    limit refuses before any publish. The bytes may stay where they are, such as in an open file
 *    (`ArtifactSource`), and are then read a piece at a time.
 *  - `fetchArtifact` reads chunks until the daemon says the artifact is complete, then verifies the
 *    digest of what arrived. Bytes that do not hash to the digest asked for are never returned.
 *    It holds the whole file, so it refuses one of more than 256 MiB before it reads any of it.
 *  - `fetchArtifactTo` is the same for a file of any size: it hands on each piece as it arrives, and the
 *    digest is verified after the last one.
 *  - `beginPut` and `commitPut` are the two ends of a put for a caller that hashed the bytes itself and
 *    sends them to the upload link `beginPut` returns, such as a browser. Neither hashes anything.
 *  - `shareArtifact` gives one file to one agent's lifecycle, under the `ref` a direct message carries. It asks
 *    again under the same `ref` when an answer is lost, so it never makes two.
 *  - `giveArtifact` is a put and a share in one, and returns the message part that names both.
 *  - `listArtifacts`, `confirmAttach`, `pinArtifact`, `unshareArtifact`: one call each.
 *
 * `fetchArtifact`, `fetchArtifactTo`, `beginPut` and `commitPut` take an optional `signal`. Once it aborts, the call rejects
 * with the signal's reason and sends nothing more; a request already in flight settles unobserved.
 *
 * A refusal is thrown as the daemon sent it (`EpEnvelopeError` with its code and outcome).
 */
import { createHash, randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { ARTIFACT_PART_KIND, type ArtifactPart } from "./artifact.js";
import { piecesOf, readFrom, sourceOf, type ArtifactSource } from "./artifact-source.js";
import {
  ARTIFACT_CHUNK_MAX, ARTIFACT_MAX_BYTES, ARTIFACTS_CONFIRM_ATTACH_COMMAND, ARTIFACTS_ENDPOINT, ARTIFACTS_FETCH_BEGIN_COMMAND, ARTIFACTS_FETCH_CHUNK_COMMAND,
  ARTIFACTS_LIST_COMMAND, ARTIFACTS_PIN_COMMAND, ARTIFACTS_PUT_BEGIN_COMMAND, ARTIFACTS_PUT_CHUNK_COMMAND, ARTIFACTS_PUT_COMMIT_COMMAND,
  type ArtifactsFetchBeginOutput, type ArtifactsFetchChunkReply, type ArtifactsListInput, type ArtifactsListOutput,
  ARTIFACTS_SHARE_COMMAND, ARTIFACTS_UNSHARE_COMMAND,
  type ArtifactsFetchFrom, type ArtifactsPutBeginOutput, type ArtifactsPutCommitOutput, type ArtifactsShareInput, type ArtifactsShareOutput, type ArtifactsShareRecipient,
} from "./artifacts-contract.js";
import type { EpArgsFit, EpAttributedReply } from "./endpoint-call.js";
import { EP_ERROR_CODES, EP_UNANSWERED, EP_UNDECLARED_ARG, EpEnvelopeError, type EpErrorCode } from "./endpoint-error.js";
import { ARTIFACTS_ACCEPT_LINK, type ArtifactsLink } from "./artifacts-contract.js";
import { getFromLink, putToLink, StoreLinkExpired } from "./artifacts-direct-client.js";

/** What these methods need from a connected endpoint. `CotalEndpoint` satisfies it. */
export interface ArtifactsCaller {
  readonly space: string;
  readonly mediatedArtifacts?: boolean;
  invokeLiveArtifact?(command: string, args: Record<string, unknown>, opts?: { fitArgs?: EpArgsFit; signal?: AbortSignal }): Promise<EpAttributedReply>;
  invokeService(endpoint: string, command: string, args?: Record<string, unknown>, opts?: { deadlineMs?: number; fitArgs?: EpArgsFit }): Promise<EpAttributedReply>;
}

/** Options for the artifact calls that can be cancelled. */
export interface ArtifactsCallOptions {
  /** Aborting it rejects the call with its reason and stops any further request. */
  signal?: AbortSignal;
}

/** The endpoint's describe drew no answer, so the command was never sent: said in words an agent can act on.
 *  It gives no advice to try again: `confirm-attach` runs after the post, and only the caller knows that.
 *  The code and the details stay, so a caller still tells silence from a refusal. The outcome is `not-executed`,
 *  as SPEC 13.3 has it for a request that was never published. Any other error is itself. */
function describeSilence(e: unknown): unknown {
  if (!(e instanceof EpEnvelopeError) || !e.details?.some((d) => d.kind === EP_UNANSWERED && d.endpoint === ARTIFACTS_ENDPOINT && d.command === "describe")) return e;
  return new EpEnvelopeError(e.code, "no file service answered in this space, so this request did not run. Files may be off here, or the service may be restarting. If it stays like this, ask whoever runs this space.", e.details, "not-executed");
}

async function call<T>(ep: ArtifactsCaller, command: string, args: Record<string, unknown>, fitArgs?: EpArgsFit, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  if (ep.mediatedArtifacts && !ep.invokeLiveArtifact)
    throw new EpEnvelopeError("unimplemented", "the dedicated file ingress is unavailable for this client", undefined, "not-executed");
  const pending = (ep.mediatedArtifacts ? ep.invokeLiveArtifact!(command, args, { fitArgs, signal })
    : ep.invokeService(ARTIFACTS_ENDPOINT, command, args, fitArgs ? { fitArgs } : undefined)).catch((e: unknown) => { throw describeSilence(e); });
  const { reply } = await (signal ? raceAbort(pending, signal) : pending);
  if (!reply.ok) {
    const err = reply.error;
    // A code outside the closed set (a newer responder) is reported as `internal`, never trusted as one.
    const code = (EP_ERROR_CODES as readonly string[]).includes(err?.code ?? "") ? err!.code as EpErrorCode : "internal";
    throw new EpEnvelopeError(code, err?.message ?? `${command} failed`, err?.details, err?.outcome);
  }
  return reply.data as T;
}

/** `pending`, or the signal's reason as soon as it aborts. The abandoned call keeps its own handlers, so
 *  its later rejection is never unhandled. */
function raceAbort<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    pending.then(
      (value) => { signal.removeEventListener("abort", onAbort); resolve(value); },
      (error: unknown) => { signal.removeEventListener("abort", onAbort); reject(error); },
    );
  });
}

/** The largest raw byte count, at most `maxRaw`, whose `put-chunk` request fits `budget`, where
 *  `frame(raw)` is the bytes the actual attempt would send carrying `raw` bytes. Throws, before
 *  anything is sent, when not even one byte fits. This is the measuring function each `put-chunk`
 *  attempt runs inside `epCall` (E21), with that attempt's own frame and the connection's limit. */
export function fitPutChunk(frame: (raw: number) => number, budget: number, maxRaw: number): number {
  // The contract bounds one chunk; a larger ask is clamped to it, never sent.
  maxRaw = Math.min(maxRaw, ARTIFACT_CHUNK_MAX);
  if (maxRaw < 1) throw new RangeError(`fitPutChunk: maxRaw must be at least 1, got ${maxRaw}`);
  if (frame(1) > budget)
    throw new EpEnvelopeError("resource-exhausted", `put-chunk: the broker's message limit leaves ${budget} bytes for a request and one raw byte of this upload frames to ${frame(1)}; nothing was sent`, undefined, "not-executed");
  if (frame(maxRaw) <= budget) return maxRaw;
  let lo = 1, hi = maxRaw;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (frame(mid) <= budget) lo = mid; else hi = mid - 1;
  }
  return lo;
}

/** Commit `bytes` to the artifact store. Returns the digest and size the daemon verified. The bytes are
 *  not yet visible to anyone: publish a reference with `multicastWithAck` and confirm it.
 *
 *  A source is read twice, once for its digest and once to send it, and again if it has to be sent again. How
 *  large it may be is the store's to say, and `put-begin` refuses past it.
 *
 *  Each `put-chunk` is sized INSIDE its own attempt (E21): the call layer hands {@link fitPutChunk} the
 *  frame that attempt would send (its route, bind, caller, nonce and deadline) and the connection's
 *  limit, and a re-resolved or re-issued attempt measures again. */
export async function putArtifact(ep: ArtifactsCaller, bytes: Uint8Array | ArtifactSource, meta: { name: string; mediaType: string }): Promise<ArtifactsPutCommitOutput> {
  const source = sourceOf(bytes);
  const hash = createHash("sha256");
  for await (const piece of piecesOf(source)) hash.update(piece);
  const digest = `sha256:${hash.digest("hex")}`;
  const { uploadId, upload } = await beginPut(ep, { name: meta.name, mediaType: meta.mediaType, size: source.size, digest });
  if (upload !== undefined) return putDirect(ep, uploadId, upload, source);
  let offset = 0, seq = 0;
  while (offset < source.size) {
    let sent = 0;
    const rest = Math.min(ARTIFACT_CHUNK_MAX, source.size - offset);
    const next = await readFrom(source, offset, rest);
    const slice = (n: number) => Buffer.from(next.subarray(0, n)).toString("base64");
    await call(ep, ARTIFACTS_PUT_CHUNK_COMMAND, { uploadId, seq, data: slice(rest) }, (measure, budget) => {
      sent = fitPutChunk((raw) => measure({ uploadId, seq, data: slice(raw) }), budget, rest);
      return { uploadId, seq, data: slice(sent) };
    });
    // A put-chunk that carried no byte makes no progress; the call layer always sizes it, so this means
    // the caller in front of it did not, and looping would never end.
    if (sent < 1) throw new EpEnvelopeError("internal", `put-chunk at offset ${offset} carried no byte; the upload cannot make progress`);
    offset += sent;
    seq += 1;
  }
  return commitPut(ep, uploadId);
}

/** Begin a put of bytes the caller has already hashed to `digest`, asking for an upload link. Returns
 *  the upload id, and the link when the store takes bytes directly: PUT the bytes there, then
 *  {@link commitPut}. Without a link, the bytes go through `put-chunk`, as {@link putArtifact} sends
 *  them. The daemon hashes what arrives and refuses a commit whose bytes do not match `digest`. */
export function beginPut(ep: ArtifactsCaller, meta: { name: string; mediaType: string; size: number; digest: string }, opts: ArtifactsCallOptions = {}): Promise<ArtifactsPutBeginOutput> {
  const begin = { name: meta.name, mediaType: meta.mediaType, size: meta.size, digest: meta.digest };
  return withAccept((accept) => call<ArtifactsPutBeginOutput>(ep, ARTIFACTS_PUT_BEGIN_COMMAND, { ...begin, ...accept }, undefined, opts.signal), opts.signal);
}

/** Commit the upload `uploadId`. Returns the digest and size the daemon verified. */
export function commitPut(ep: ArtifactsCaller, uploadId: string, opts: ArtifactsCallOptions = {}): Promise<ArtifactsPutCommitOutput> {
  return call<ArtifactsPutCommitOutput>(ep, ARTIFACTS_PUT_COMMIT_COMMAND, { uploadId }, undefined, opts.signal);
}

/** Call with `accept: ["link"]`, and once more without it only when a revision 2 responder's contract
 *  refused that one key before anything was published. */
async function withAccept<T>(run: (accept: { accept?: string[] }) => Promise<T>, signal?: AbortSignal): Promise<T> {
  try {
    return await run({ accept: [ARTIFACTS_ACCEPT_LINK] });
  } catch (e) {
    const older = e instanceof EpEnvelopeError && e.outcome === "not-executed"
      && (e.details ?? []).some((d) => (d as { kind?: unknown; property?: unknown }).kind === EP_UNDECLARED_ARG && (d as { property?: unknown }).property === "accept");
    if (!older) throw e;
    signal?.throwIfAborted();
    return run({});
  }
}

/** The store's own copy of an upload runs while its commit waits. How long that may take: a bound on how long
 *  the commit is asked for again. */
const copyWaitMs = (size: number): number => 20_000 + (size / (16 * 1024 * 1024)) * 1000;
/** Whether the same request may succeed later: no answer came in time, or the server could not say. */
const maySucceedLater = (e: unknown): boolean =>
  e instanceof EpEnvelopeError && (e.code === "deadline-exceeded" || e.code === "unavailable") && !/begin again$/.test(e.message);

/** Commit an upload to a direct store. Its commit may be repeated: it answers the same once it is done. */
async function commitDirect(ep: ArtifactsCaller, uploadId: string, size: number): Promise<ArtifactsPutCommitOutput> {
  const until = Date.now() + copyWaitMs(size);
  for (;;) {
    try { return await commitPut(ep, uploadId); }
    catch (e) { if (!maySucceedLater(e) || Date.now() >= until) throw e; }
    await delay(1000);
  }
}

/** How long an upload whose answer was lost, and that cannot be sent again, is still waited for. */
const ARRIVAL_WAIT_MS = 30_000;

/** The direct put: the bytes go to the store, and the commit decides what landed. */
async function putDirect(ep: ArtifactsCaller, uploadId: string, upload: ArtifactsLink, source: ArtifactSource): Promise<ArtifactsPutCommitOutput> {
  const first = await putToLink(upload, source);
  let sentAgain = false, until: number | undefined, unread: unknown;
  for (;;) {
    try { return await commitDirect(ep, uploadId, source.size); }
    catch (e) {
      if (!(e instanceof EpEnvelopeError && /has not arrived at the store/.test(e.message))) throw e;
      // The store answered the only PUT with a definite refusal, so nothing is coming.
      if (first.kind === "refused") throw new EpEnvelopeError("failed-precondition", `putArtifact: the store refused the upload (HTTP ${first.status})`);
      // A lost or failed send: once more while the link is still good. After that, what was sent may still land,
      // the first one too when the second was refused or could not be read.
      if (!sentAgain && Date.parse(upload.expiresAt) > Date.now()) {
        sentAgain = true;
        await putToLink(upload, source).catch((error: unknown) => { unread = error; });
        continue;
      }
      until ??= Date.now() + ARRIVAL_WAIT_MS;
      if (Date.now() >= until) throw unread ?? e;
    }
    await delay(2000);
  }
}

/** The bytes of `digest`, verified against the digest: as attached in a channel, as shared under a ref, or with
 *  neither as shared with or by the caller. A file of more than {@link ARTIFACT_MAX_BYTES} is refused, since it is
 *  held in memory: read it with {@link fetchArtifactTo}. */
export async function fetchArtifact(ep: ArtifactsCaller, digest: string, from: string | { ref: string } | undefined, opts: ArtifactsCallOptions = {}): Promise<{ name: string; mediaType: string; bytes: Uint8Array }> {
  const parts: Uint8Array[] = [];
  const { name, mediaType } = await fetchArtifactTo(ep, digest, from, ({ size }) => {
    if (size > ARTIFACT_MAX_BYTES) throw new EpEnvelopeError("resource-exhausted", `fetchArtifact: ${size} bytes is over the ${ARTIFACT_MAX_BYTES} bytes that it holds in memory; read the file with fetchArtifactTo`);
    return (piece) => { parts.push(piece); };
  }, opts);
  return { name, mediaType, bytes: new Uint8Array(Buffer.concat(parts)) };
}

/** How long to wait before a piece is asked for again, each time. */
const PIECE_RETRY_MS = [1000, 4000];

/** What `fetch-begin` says of `digest` when the caller has neither a channel nor a ref for it, with the ref of the share
 *  that opens it. A service below revision 6 cannot look one up, and its refusal of the form is told in words that help. */
async function beginByDigest(ep: ArtifactsCaller, digest: string, signal?: AbortSignal): Promise<ArtifactsFetchBeginOutput & { ref: string }> {
  const { ref, ...head } = await call<ArtifactsFetchBeginOutput>(ep, ARTIFACTS_FETCH_BEGIN_COMMAND, { digest }, undefined, signal).catch((e: unknown) => {
    if (!(e instanceof EpEnvelopeError) || e.code !== "bad-request" || !/^sha256:[0-9a-f]{64}$/.test(digest)) throw e;
    throw new EpEnvelopeError("bad-request", "the file service of this space is an older version, which opens a file from a direct message only with its ref. Give the ref that the message shows beside the digest. If it shows none, ask the sender to send the file again.", e.details, "not-executed");
  });
  if (ref === undefined) throw new EpEnvelopeError("internal", "fetch-begin found a file by its digest and did not say under which ref");
  return { ...head, ref };
}

/** Read `digest` in order, a piece at a time, for a file too large to hold in memory. `from` is a channel, a ref, or
 *  undefined for a file shared with or by the caller whose ref it does not know. `open` gets what the file is
 *  and returns what takes each piece. The digest is verified after the last piece, so what was taken counts
 *  for nothing until this resolves, and the caller throws it away when this rejects. A piece that did not
 *  arrive is asked for again, twice at most, and one whose link was over when the store got it, once. */
export async function fetchArtifactTo(ep: ArtifactsCaller, digest: string, from: string | { ref: string } | undefined,
  open: (head: ArtifactsFetchBeginOutput) => (piece: Uint8Array) => void | Promise<void>, opts: ArtifactsCallOptions = {}): Promise<ArtifactsFetchBeginOutput> {
  const { signal } = opts;
  const found = from === undefined ? await beginByDigest(ep, digest, signal) : undefined;
  const at: ArtifactsFetchFrom = typeof from === "string" ? { channel: from } : { ref: (from ?? found!).ref };
  const head = found ?? await call<ArtifactsFetchBeginOutput>(ep, ARTIFACTS_FETCH_BEGIN_COMMAND, { digest, ...at }, undefined, signal);
  const pieceAt = async (offset: number): Promise<{ piece: Uint8Array; complete: boolean }> => {
    const r = await withAccept((accept) => call<ArtifactsFetchChunkReply>(ep, ARTIFACTS_FETCH_CHUNK_COMMAND, { digest, ...at, offset, ...accept }, undefined, signal), signal);
    return { piece: "link" in r ? await getFromLink(r.link, offset, r.length, head.size, signal) : Buffer.from(r.data, "base64"), complete: r.complete };
  };
  const take = open(head);
  const hash = createHash("sha256");
  let offset = 0, failures = 0, renewed = false;
  for (;;) {
    let next: Awaited<ReturnType<typeof pieceAt>>;
    try { next = await pieceAt(offset); }
    catch (e) {
      // The endpoint checks the right to the file again before it gives the next link.
      if (e instanceof StoreLinkExpired && !renewed) { renewed = true; continue; }
      if (!maySucceedLater(e) || failures >= PIECE_RETRY_MS.length) throw e;
      await delay(PIECE_RETRY_MS[failures++], undefined, { signal }).catch(() => signal?.throwIfAborted());
      continue;
    }
    failures = 0;
    renewed = false;
    const { piece, complete } = next;
    if (piece.byteLength === 0 && !complete)
      throw new EpEnvelopeError("internal", `fetch-chunk returned no bytes at offset ${offset} without completing; the transfer cannot make progress`);
    offset += piece.byteLength;
    if (offset > head.size) throw new EpEnvelopeError("internal", `fetch returned more than the ${head.size} bytes it announced`);
    hash.update(piece);
    await take(piece);
    if (complete) break;
  }
  signal?.throwIfAborted();
  if (offset !== head.size) throw new EpEnvelopeError("internal", `fetch ended after ${offset} of the ${head.size} bytes it announced`);
  const got = `sha256:${hash.digest("hex")}`;
  if (got !== digest) throw new EpEnvelopeError("internal", `the fetched bytes hash to ${got}, not ${digest}; they were discarded`);
  return head;
}

/** One page of the artifacts attached in `channel`. */
export function listArtifacts(ep: ArtifactsCaller, input: ArtifactsListInput): Promise<ArtifactsListOutput> {
  return call<ArtifactsListOutput>(ep, ARTIFACTS_LIST_COMMAND, { ...input });
}

/** Attach `digest` to `channel`, proving the caller published the post acknowledged at `seq`. */
export async function confirmAttach(ep: ArtifactsCaller, args: { digest: string; channel: string; seq: number }): Promise<void> {
  await call(ep, ARTIFACTS_CONFIRM_ATTACH_COMMAND, { ...args });
}

const messageOf = (e: unknown): string => e instanceof Error ? e.message : String(e);
/** Whether a request that failed says of itself that it did nothing. */
const didNothing = (e: unknown): boolean => e instanceof Error && (e as { outcome?: unknown }).outcome === "not-executed";

/** A share whose answer was lost, and that a second request did not settle: whether it stands is not known.
 *  {@link unshareArtifact} with `share` ends it if it does. An endpoint that lets it through answers with `unknown`,
 *  and with the digest and the `ref` in a detail, so a caller whose credential covers `unshare` can end it too. */
export class ShareUnconfirmed extends EpEnvelopeError {
  constructor(readonly share: ArtifactsShareInput, cause: unknown) {
    super("unavailable", `whether the file was shared is not known: ${messageOf(cause)}`,
      [{ kind: "ai.cotal.artifacts.share-unconfirmed", digest: share.digest, ref: share.ref }], "unknown");
    this.cause = cause;
    this.name = "ShareUnconfirmed";
  }
}

/** Give `digest` to one agent as it runs now, for a direct message to it. The answer's `ref` opens the file for
 *  that agent and for the caller, whether or not a message with it is ever sent; {@link unshareArtifact} takes
 *  it back. Every call makes a new share. Unless the answer says that nothing ran, the same share is asked for once
 *  more. A refusal of that second request says nothing about the first, so unless it succeeds
 *  {@link ShareUnconfirmed} is thrown with what names the share. */
export async function shareArtifact(ep: ArtifactsCaller, { digest, to: { owner, actor, lifecycleUid } }: Omit<ArtifactsShareInput, "ref">): Promise<{ ref: string; expiresAt: number }> {
  const ref = randomBytes(16).toString("hex");
  const share: ArtifactsShareInput = { ref, digest, to: { owner, actor, ...(lifecycleUid === undefined ? {} : { lifecycleUid }) } };
  const ask = async () => ({ ref, expiresAt: (await call<ArtifactsShareOutput>(ep, ARTIFACTS_SHARE_COMMAND, { ...share })).expiresAt });
  try { return await ask(); }
  catch (e) { if (didNothing(e)) throw e; }
  try { return await ask(); }
  catch (e) { throw new ShareUnconfirmed(share, e); }
}

/** Give a file to one agent as it runs now: {@link putArtifact}, then {@link shareArtifact}. `part` is the `artifact`
 *  part (SPEC section 5) that opens it: hand it to that agent as it is, in a direct message or in a command's
 *  answer. `expiresAt` is when the share ends. It throws what the two throw, with an outcome that is true of both
 *  together: `not-executed` only when no request of the call did anything, `executed` when the file was uploaded and
 *  the share refused, and `unknown` for everything between. Its `cause` is what was thrown. A recipient that does
 *  not run is refused that late, and the file is then the caller's alone. It does not check where `to` comes from: an endpoint
 *  passes the caller of the request, never an argument. */
export async function giveArtifact(ep: ArtifactsCaller, bytes: Uint8Array | ArtifactSource, meta: { name: string; mediaType: string }, to: ArtifactsShareRecipient): Promise<{ part: ArtifactPart & { ref: string }; expiresAt: number }> {
  // Whether the upload has its receipt, and whether a request of the step under way, the upload or the share, did
  // something or may have.
  let uploaded = false, ran = false;
  const asked: ArtifactsCaller = { space: ep.space, invokeService: async (...request) => {
    try {
      const answer = await ep.invokeService(...request);
      ran ||= answer.reply.ok || answer.reply.error?.outcome !== "not-executed";
      return answer;
    } catch (e) {
      ran ||= !didNothing(describeSilence(e));
      throw e;
    }
  } };
  const whole = (e: unknown): never => {
    // One that the source of the bytes throws is about another file.
    const unconfirmed = e instanceof ShareUnconfirmed;
    if (unconfirmed && uploaded) throw e;
    const known = e instanceof EpEnvelopeError && !unconfirmed ? e : undefined, message = messageOf(e);
    // Before its receipt, what the upload did is open: a refusal speaks for its own request, and the bytes may have
    // gone to the store by a link.
    const outcome = ran ? "unknown" : uploaded ? "executed" : "not-executed";
    const error = new EpEnvelopeError(known?.code ?? "unavailable", uploaded ? `the file was uploaded and not shared: ${message}` : message, known?.details, outcome);
    error.cause = e;
    throw error;
  };
  const { digest, size } = await putArtifact(asked, bytes, meta).catch(whole);
  uploaded = true;
  ran = false;
  const { ref, expiresAt } = await shareArtifact(asked, { digest, to }).catch(whole);
  return { part: { kind: ARTIFACT_PART_KIND, name: meta.name, mediaType: meta.mediaType, digest, size, ref }, expiresAt };
}

/** End a share the caller made, or one made for it. `not-found` when none of this lifecycle's was found under that
 *  `ref` at that moment: a share still being made can complete after it. */
export async function unshareArtifact(ep: ArtifactsCaller, args: { digest: string; ref: string }): Promise<void> {
  await call(ep, ARTIFACTS_UNSHARE_COMMAND, { digest: args.digest, ref: args.ref });
}

/** Clear the expiry of `digest`'s attachment in `channel`. */
export async function pinArtifact(ep: ArtifactsCaller, args: { digest: string; channel: string }): Promise<void> {
  await call(ep, ARTIFACTS_PIN_COMMAND, { ...args });
}
