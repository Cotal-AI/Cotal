/**
 * The client's HTTP leg of the `artifacts` direct path (SPEC 13.23 revision 3). A link is a bearer for
 * one key or one range: it is used once, never logged, and never put in an error. Every failure here
 * carries the HTTP status at most.
 */
import { ARTIFACT_RANGE_MAX, type ArtifactsLink } from "./artifacts-contract.js";
import { EpEnvelopeError } from "./endpoint-error.js";

/** How long one link request may take. */
const LINK_TIMEOUT_MS = 120_000;

/** What a PUT to an upload link came to. `landed` is false only when the store definitely refused. */
export type DirectPutOutcome = { kind: "sent"; status: number } | { kind: "refused"; status: number } | { kind: "unknown" };

/** PUT `bytes` to `link` with exactly the signed headers. Never throws on the network: the commit
 *  decides what happened. A definite `4xx` other than `412` means nothing landed. */
export async function putToLink(link: ArtifactsLink, bytes: Uint8Array): Promise<DirectPutOutcome> {
  const headers = { ...link.headers };
  delete headers["content-length"];
  let r: Response;
  try {
    // A Blob of known size, so the length sent is the length signed.
    const body = new Blob([bytes as Uint8Array<ArrayBuffer>]);
    r = await fetch(link.url, { method: "PUT", headers, body, redirect: "error", signal: AbortSignal.timeout(LINK_TIMEOUT_MS) });
    await r.arrayBuffer().catch(() => undefined);
  } catch {
    return { kind: "unknown" };
  }
  if (r.status >= 400 && r.status < 500 && r.status !== 412) return { kind: "refused", status: r.status };
  return { kind: "sent", status: r.status };
}

/** GET `length` bytes from `offset` through `link`. Requires `206`, the asked `Content-Range`, the
 *  safe type and disposition, and exactly `length` bytes; reads no more than that. When `signal`
 *  aborts, the request and the body read stop and the signal's reason is thrown. */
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
