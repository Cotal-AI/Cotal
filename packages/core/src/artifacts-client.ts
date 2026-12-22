/**
 * Client methods for the `artifacts` endpoint (A1, plan section 7): thin delegators over one endpoint's
 * `invokeService`. Server code lives in the delivery daemon; core holds the wire contract and this.
 *
 *  - `putArtifact` stages, sends and commits bytes, sizing every chunk inside the ACTUAL attempt that
 *    sends it (E6, E21): the envelope depends on the caller's names, the instance it binds, the deadline
 *    and a sequence that grows digits as the transfer proceeds, and a re-issue may change any of them,
 *    so the attempt measures its own frame. A call that cannot carry one raw byte under the broker's
 *    limit refuses before any publish.
 *  - `fetchArtifact` reads chunks until the daemon says the artifact is complete, then verifies the
 *    digest of what arrived. Bytes that do not hash to the digest asked for are never returned.
 *  - `beginPut` and `commitPut` are the two ends of a put for a caller that hashed the bytes itself and
 *    sends them to the upload link `beginPut` returns, such as a browser. Neither hashes anything.
 *  - `listArtifacts`, `confirmAttach`, `pinArtifact`: one call each.
 *  - `attachBegin`, `attachAccept`, `attachCancel`, `attachState`: one call each, for attachments
 *    addressed to one peer (revision 4). `fetchAttempt` reads an accepted attempt as `fetchArtifact`
 *    reads a channel attachment, and verifies the bytes against the digest the daemon names.
 *    `attemptReadable` asks only whether the caller may read one now.
 *
 * `fetchArtifact`, `beginPut` and `commitPut` take an optional `signal`. Once it aborts, the call rejects
 * with the signal's reason and sends nothing more; a request already in flight settles unobserved.
 *
 * A refusal is thrown as the daemon sent it (`EpEnvelopeError` with its code and outcome).
 */
import { createHash } from "node:crypto";
import {
  ARTIFACT_CHUNK_MAX, ARTIFACTS_CONFIRM_ATTACH_COMMAND, ARTIFACTS_ENDPOINT, ARTIFACTS_FETCH_BEGIN_COMMAND, ARTIFACTS_FETCH_CHUNK_COMMAND,
  ARTIFACTS_LIST_COMMAND, ARTIFACTS_PIN_COMMAND, ARTIFACTS_PUT_BEGIN_COMMAND, ARTIFACTS_PUT_CHUNK_COMMAND, ARTIFACTS_PUT_COMMIT_COMMAND,
  ARTIFACTS_ATTACH_ACCEPT_COMMAND, ARTIFACTS_ATTACH_BEGIN_COMMAND, ARTIFACTS_ATTACH_CANCEL_COMMAND, ARTIFACTS_ATTACH_STATE_COMMAND,
  type ArtifactAttemptState, type ArtifactsAttachAcceptInput, type ArtifactsAttachBeginInput, type ArtifactsAttachBeginOutput,
  type ArtifactsAttachStateOutput, type ArtifactsFetchAttemptBeginOutput,
  type ArtifactsFetchBeginOutput, type ArtifactsFetchChunkReply, type ArtifactsListInput, type ArtifactsListOutput,
  type ArtifactsPutBeginOutput, type ArtifactsPutCommitOutput,
} from "./artifacts-contract.js";
import type { EpArgsFit, EpAttributedReply } from "./endpoint-call.js";
import { EP_ERROR_CODES, EP_UNDECLARED_ARG, EpEnvelopeError, type EpErrorCode } from "./endpoint-error.js";
import { ARTIFACTS_ACCEPT_LINK, type ArtifactsLink } from "./artifacts-contract.js";
import { getFromLink, putToLink } from "./artifacts-direct-client.js";

/** What these methods need from a connected endpoint. `CotalEndpoint` satisfies it. */
export interface ArtifactsCaller {
  readonly space: string;
  invokeService(endpoint: string, command: string, args?: Record<string, unknown>, opts?: { deadlineMs?: number; fitArgs?: EpArgsFit }): Promise<EpAttributedReply>;
}

/** Options for the artifact calls that can be cancelled. */
export interface ArtifactsCallOptions {
  /** Aborting it rejects the call with its reason and stops any further request. */
  signal?: AbortSignal;
}

async function call<T>(ep: ArtifactsCaller, command: string, args: Record<string, unknown>, fitArgs?: EpArgsFit, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  const pending = ep.invokeService(ARTIFACTS_ENDPOINT, command, args, fitArgs ? { fitArgs } : undefined);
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
 *  Each `put-chunk` is sized INSIDE its own attempt (E21): the call layer hands {@link fitPutChunk} the
 *  frame that attempt would send (its route, bind, caller, nonce and deadline) and the connection's
 *  limit, and a re-resolved or re-issued attempt measures again. */
export async function putArtifact(ep: ArtifactsCaller, bytes: Uint8Array, meta: { name: string; mediaType: string }): Promise<ArtifactsPutCommitOutput> {
  const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  const { uploadId, upload } = await beginPut(ep, { name: meta.name, mediaType: meta.mediaType, size: bytes.byteLength, digest });
  if (upload !== undefined) return putDirect(ep, uploadId, upload, bytes);
  let offset = 0, seq = 0;
  while (offset < bytes.byteLength) {
    let sent = 0;
    const rest = Math.min(ARTIFACT_CHUNK_MAX, bytes.byteLength - offset);
    const slice = (n: number) => Buffer.from(bytes.subarray(offset, offset + n)).toString("base64");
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

/** The direct put: the bytes go to the store, and the commit decides what landed. */
async function putDirect(ep: ArtifactsCaller, uploadId: string, upload: ArtifactsLink, bytes: Uint8Array): Promise<ArtifactsPutCommitOutput> {
  const first = await putToLink(upload, bytes);
  const commit = () => commitPut(ep, uploadId);
  const notArrived = (e: unknown) => e instanceof EpEnvelopeError && /has not arrived at the store/.test(e.message);
  try {
    return await commit();
  } catch (e) {
    if (!notArrived(e)) throw e;
    // A definite refusal means nothing landed: say so, never "not arrived".
    if (first.kind === "refused") throw new EpEnvelopeError("failed-precondition", `putArtifact: the store refused the upload (HTTP ${first.status})`);
    // A lost or failed send: once more while the link is still good, then commit again.
    if (Date.parse(upload.expiresAt) <= Date.now()) throw e;
    const again = await putToLink(upload, bytes);
    try { return await commit(); }
    catch (e2) {
      if (notArrived(e2) && again.kind === "refused") throw new EpEnvelopeError("failed-precondition", `putArtifact: the store refused the upload (HTTP ${again.status})`);
      throw e2;
    }
  }
}

/** The bytes of `digest` as attached in `channel`, verified against the digest. */
export async function fetchArtifact(ep: ArtifactsCaller, digest: string, channel: string, opts: ArtifactsCallOptions = {}): Promise<{ name: string; mediaType: string; bytes: Uint8Array }> {
  const { signal } = opts;
  const head = await call<ArtifactsFetchBeginOutput>(ep, ARTIFACTS_FETCH_BEGIN_COMMAND, { digest, channel }, undefined, signal);
  return { name: head.name, mediaType: head.mediaType, bytes: await fetchBytes(ep, { digest, channel }, digest, head.size, signal) };
}

/** The bytes an accepted attachment attempt names, verified against the digest `fetch-begin`
 *  answered. Only the attempt's two ends may read it; every other caller gets one refusal, whether or
 *  not the attempt exists. */
export async function fetchAttempt(ep: ArtifactsCaller, attemptId: string, opts: ArtifactsCallOptions = {}): Promise<{ digest: string; name: string; mediaType: string; bytes: Uint8Array }> {
  const { signal } = opts;
  const head = await call<ArtifactsFetchAttemptBeginOutput>(ep, ARTIFACTS_FETCH_BEGIN_COMMAND, { attempt: attemptId }, undefined, signal);
  if (typeof head.digest !== "string") throw new EpEnvelopeError("internal", "fetch-begin answered an attempt without its digest, so its bytes cannot be checked");
  return { digest: head.digest, name: head.name, mediaType: head.mediaType, bytes: await fetchBytes(ep, { attempt: attemptId }, head.digest, head.size, signal) };
}

/** Whether the caller may read an accepted attempt now: one `fetch-begin` by attempt, and no bytes.
 *  False when the daemon refuses the read. A call that does not complete throws, so a lost answer is
 *  never read as a refusal. */
export async function attemptReadable(ep: ArtifactsCaller, attemptId: string, opts: ArtifactsCallOptions = {}): Promise<boolean> {
  try {
    await call<ArtifactsFetchAttemptBeginOutput>(ep, ARTIFACTS_FETCH_BEGIN_COMMAND, { attempt: attemptId }, undefined, opts.signal);
    return true;
  } catch (e) {
    if (e instanceof EpEnvelopeError && e.code === "permission-denied" && e.outcome === "not-executed") return false;
    throw e;
  }
}

/** Read chunks for `selector` until the daemon says the artifact is complete, and return the bytes
 *  only when they hash to `digest`. */
async function fetchBytes(ep: ArtifactsCaller, selector: Record<string, unknown>, digest: string, size: number, signal?: AbortSignal): Promise<Uint8Array> {
  const parts: Buffer[] = [];
  let offset = 0;
  for (;;) {
    const r = await withAccept((accept) => call<ArtifactsFetchChunkReply>(ep, ARTIFACTS_FETCH_CHUNK_COMMAND, { ...selector, offset, ...accept }, undefined, signal), signal);
    const chunk = "link" in r ? Buffer.from(await getFromLink(r.link, offset, r.length, size, signal)) : Buffer.from(r.data, "base64");
    if (chunk.byteLength === 0 && !r.complete)
      throw new EpEnvelopeError("internal", `fetch-chunk returned no bytes at offset ${offset} without completing; the transfer cannot make progress`);
    parts.push(chunk);
    offset += chunk.byteLength;
    if (offset > size) throw new EpEnvelopeError("internal", `fetch returned more than the ${size} bytes it announced`);
    if (r.complete) break;
  }
  const bytes = Buffer.concat(parts);
  const got = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  if (got !== digest) throw new EpEnvelopeError("internal", `the fetched bytes hash to ${got}, not ${digest}; they were discarded`);
  return new Uint8Array(bytes);
}

/** One page of the artifacts attached in `channel`. */
export function listArtifacts(ep: ArtifactsCaller, input: ArtifactsListInput): Promise<ArtifactsListOutput> {
  return call<ArtifactsListOutput>(ep, ARTIFACTS_LIST_COMMAND, { ...input });
}

/** Attach `digest` to `channel`, proving the caller published the post acknowledged at `seq`. */
export async function confirmAttach(ep: ArtifactsCaller, args: { digest: string; channel: string; seq: number }): Promise<void> {
  await call(ep, ARTIFACTS_CONFIRM_ATTACH_COMMAND, { ...args });
}

/** Clear the expiry of `digest`'s attachment in `channel`. */
export async function pinArtifact(ep: ArtifactsCaller, args: { digest: string; channel: string }): Promise<void> {
  await call(ep, ARTIFACTS_PIN_COMMAND, { ...args });
}

/** Open an attachment attempt for a digest the caller holds, addressed to one peer and carried by a
 *  direct message or a Session turn. It is readable by no one until `attachAccept` presents a
 *  statement a trusted attester signed. */
export function attachBegin(ep: ArtifactsCaller, args: ArtifactsAttachBeginInput): Promise<ArtifactsAttachBeginOutput> {
  return call<ArtifactsAttachBeginOutput>(ep, ARTIFACTS_ATTACH_BEGIN_COMMAND, { ...args });
}

/** Present the attester's statement for an attempt the caller opened. */
export async function attachAccept(ep: ArtifactsCaller, args: ArtifactsAttachAcceptInput): Promise<void> {
  await call(ep, ARTIFACTS_ATTACH_ACCEPT_COMMAND, { ...args });
}

/** Withdraw an attempt. Idempotent; a cancel only ever removes access. */
export async function attachCancel(ep: ArtifactsCaller, attemptId: string): Promise<void> {
  await call(ep, ARTIFACTS_ATTACH_CANCEL_COMMAND, { attemptId });
}

/** The state of each named attempt, in order: the attempt's state when the caller opened it, and
 *  `refused` for any other id. */
export async function attachState(ep: ArtifactsCaller, attemptIds: string[]): Promise<ArtifactAttemptState[]> {
  return (await call<ArtifactsAttachStateOutput>(ep, ARTIFACTS_ATTACH_STATE_COMMAND, { attemptIds })).states;
}
