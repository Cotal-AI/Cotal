/**
 * The client's HTTP leg of the `artifacts` direct path (SPEC 13.23 revision 3). A link is a bearer for
 * one key or one range: it is used once, never logged, and never put in an error. Every failure here
 * carries the HTTP status at most.
 */
import { pipeline } from "node:stream/promises";
import { piecesOf, type ArtifactSource } from "./artifact-source.js";
import { ARTIFACT_RANGE_MAX, type ArtifactsLink } from "./artifacts-contract.js";
import { EpEnvelopeError } from "./endpoint-error.js";

/** How long one range may take, and how long an upload may go without a byte moving. */
const LINK_TIMEOUT_MS = 120_000;

/** What a PUT to an upload link came to. `landed` is false only when the store definitely refused. */
export type DirectPutOutcome = { kind: "sent"; status: number } | { kind: "refused"; status: number } | { kind: "unknown" };

/** PUT the bytes of `source` to `link` with exactly the signed headers, reading them as they go out. Never
 *  throws on the network: the commit decides what happened. A definite `4xx` other than `412` means nothing
 *  landed. Throws when the source cannot be read. */
export async function putToLink(link: ArtifactsLink, source: ArtifactSource): Promise<DirectPutOutcome> {
  let unread: { error: unknown } | undefined;
  const body = async function* () {
    try { yield* piecesOf(source); } catch (error) { unread = { error }; throw error; }
  };
  // `fetch` sends a stream without its length, which a store refuses, so this is a plain request. It follows
  // no redirect. `node:http` is loaded here because an import of it makes Node load its whole `fetch`
  // client, 1.7 MB of heap, into every process that imports this package.
  const { request } = new URL(link.url).protocol === "https:" ? await import("node:https") : await import("node:http");
  const req = request(link.url, {
    method: "PUT", headers: { ...link.headers, "content-length": String(source.size) }, timeout: LINK_TIMEOUT_MS,
  });
  const answer = new Promise<number | undefined>((resolve) => {
    req.on("error", () => {});
    req.once("timeout", () => req.destroy());
    req.once("close", () => resolve(undefined));
    req.once("response", (res) => {
      res.on("error", () => {});
      res.resume();
      resolve(res.statusCode);
      // A store that answers before it has the bytes wants none of the rest.
      if (!req.writableFinished) req.destroy();
    });
  });
  await pipeline(body(), req).catch(() => {});
  if (unread !== undefined) { req.destroy(); throw unread.error; }
  const status = await answer;
  if (status === undefined) return { kind: "unknown" };
  return { kind: status >= 400 && status < 500 && status !== 412 ? "refused" : "sent", status };
}

/** The store refused a download link because its time was over. */
export class StoreLinkExpired extends EpEnvelopeError {
  constructor() { super("internal", "fetchArtifact: the store refused the link because its time was over"); }
}

/** Whether the store's refusal says that the link's time was over. Reads little more than 4 KiB of it. */
async function saysExpired(r: Response): Promise<boolean> {
  const reader = r.body?.getReader();
  if (reader === undefined) return false;
  const said: Uint8Array[] = [];
  let got = 0;
  try {
    while (got < 4096) {
      const { done, value } = await reader.read();
      if (done) break;
      said.push(value);
      got += value.byteLength;
    }
  } catch { /* What arrived is what it said. */ }
  await reader.cancel().catch(() => undefined);
  return /expired/i.test(Buffer.concat(said).toString("latin1"));
}

/** GET `length` bytes from `offset` through `link`. Requires `206`, the asked `Content-Range`, the
 *  safe type and disposition, and exactly `length` bytes; reads no more than that. When `signal`
 *  aborts, the request and the body read stop and the signal's reason is thrown. Throws
 *  {@link StoreLinkExpired} when the link's time was over. */
export async function getFromLink(link: ArtifactsLink, offset: number, length: number, total: number, signal?: AbortSignal): Promise<Uint8Array> {
  if (!Number.isSafeInteger(length) || length < 1 || length > ARTIFACT_RANGE_MAX) throw linkError("the range link asks for a length out of bounds");
  const timeout = AbortSignal.timeout(LINK_TIMEOUT_MS);
  let r: Response;
  try {
    r = await fetch(link.url, { headers: { ...link.headers }, redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  } catch {
    if (signal?.aborted) throw signal.reason;
    throw linkError("the store did not answer a range request", "unavailable");
  }
  if (r.status === 404) { await r.body?.cancel(); throw linkError("the store no longer holds the bytes", "not-found"); }
  if (r.status === 403) {
    const over = await saysExpired(r);
    signal?.throwIfAborted();
    throw over ? new StoreLinkExpired() : linkError("the store answered a range request with HTTP 403");
  }
  if (r.status !== 206) { await r.body?.cancel(); throw linkError(`the store answered a range request with HTTP ${r.status}`); }
  const want = `bytes ${offset}-${offset + length - 1}/${total}`;
  if (r.headers.get("content-range") !== want) { await r.body?.cancel(); throw linkError("the store answered another range"); }
  if (r.headers.get("content-type") !== "application/octet-stream" || r.headers.get("content-disposition") !== "attachment") {
    await r.body?.cancel();
    throw linkError("the store did not serve the range with the safe headers");
  }
  const out = new Uint8Array(length);
  let got = 0;
  const reader = r.body?.getReader();
  if (reader === undefined) throw linkError("the store sent no body");
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (got + value.byteLength > length) { await reader.cancel(); throw linkError("the store sent more than the range"); }
      out.set(value, got);
      got += value.byteLength;
    }
  } catch (e) {
    if (e instanceof EpEnvelopeError) throw e;
    if (signal?.aborted) { await reader.cancel().catch(() => undefined); throw signal.reason; }
    throw linkError("the range transfer broke off", "unavailable");
  }
  if (got !== length) throw linkError("the store sent less than the range", "unavailable");
  return out;
}

function linkError(message: string, code: "internal" | "unavailable" | "not-found" = "internal"): EpEnvelopeError {
  return new EpEnvelopeError(code, `fetchArtifact: ${message}`);
}
