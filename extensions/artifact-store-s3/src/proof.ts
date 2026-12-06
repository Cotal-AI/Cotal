/**
 * The bind proof (SPEC 13.23, revision 3). No store is trusted on its documentation: before a
 * space serves on this store, and daily after, the signed-request rules the possession proof rests on
 * are tested against the bound bucket itself. A failed cell refuses by name.
 *
 * Proof objects live under `=proof` in place of a generation. The sweeper removes them when the proof
 * ends; `sweepProofs` removes any a crash left behind.
 */
import { createHash, randomBytes } from "node:crypto";
import type { ArtifactStoreGuard } from "@cotal-ai/core";
import { S3StoreError } from "./clients.js";
import type { S3DirectStore } from "./store.js";
import { SAFE_METADATA } from "./store.js";

const PREFIX = "artifact-store-s3: the bind proof failed at ";
const refused = (cell: string, why: string): Error => new Error(`${PREFIX}${cell}: ${why}`);

/** A proof failure: always names its cell, and how many of the proof's own objects it could not remove. */
export class S3ProofError extends Error {
  constructor(message: string, readonly leftovers: number) {
    super(leftovers > 0 ? `${message}; ${leftovers} of the proof's test objects under =proof/ could not be removed` : message);
    this.name = "S3ProofError";
  }
}

/** One HTTP request to a signed link. The URL never leaves this function. */
async function send(url: string, init: RequestInit): Promise<{ status: number; body: Buffer; headers: Headers }> {
  let r: Response;
  try { r = await fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(30_000) }); }
  catch { throw new S3StoreError("proof request", undefined, undefined, true); }
  return { status: r.status, body: Buffer.from(await r.arrayBuffer()), headers: r.headers };
}

export async function runProof(store: S3DirectStore, level: "bind" | "daily", guard: ArtifactStoreGuard): Promise<void> {
  const keys = store.proofKeys();
  const bytes = randomBytes(64 * 1024 + 7);
  const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  const other = Buffer.from(bytes); other[0] = other[0]! ^ 1;
  /** Keys this proof may have stored, removed at its end. A key leaves the set once it is removed. */
  const written = new Set<string>();
  let cell = level === "bind" ? "B4" : "B2";
  let failure: unknown;
  try {
    // B4 first: absence must be provable before any decision depends on it.
    if (level === "bind") await proveAbsence(store, keys.durable);
    cell = "B2";

    // B2: the link signs the checksum, the length, create-only and the content type.
    const link = await store.uploadLinkFor(keys.stage, digest, bytes.length);

    cell = "B3";
    // B3: refused, and nothing stored, for each way a client could stretch the link.
    const tries: [string, Record<string, string>, Buffer][] = [
      ["other bytes under the signed checksum", link.headers, other],
      ["the checksum header left out", omit(link.headers, "x-amz-checksum-sha256"), bytes],
    ];
    if (level === "bind") {
      tries.push(
        ["a changed checksum header", { ...link.headers, "x-amz-checksum-sha256": Buffer.alloc(32, 7).toString("base64") }, bytes],
        ["a body one byte longer", { ...link.headers, "content-length": String(bytes.length + 1) }, Buffer.concat([bytes, Buffer.alloc(1)])],
        ["a body one byte shorter", { ...link.headers, "content-length": String(bytes.length - 1) }, bytes.subarray(0, bytes.length - 1)],
        ["another content type", { ...link.headers, "content-type": "text/html" }, bytes],
        ["no content type", omit(link.headers, "content-type"), bytes],
        ["an unsigned x-amz-meta header", { ...link.headers, "x-amz-meta-probe": "1" }, bytes],
        ["an unsigned x-amz-copy-source header", { ...link.headers, "x-amz-copy-source": "/elsewhere/key" }, bytes],
      );
    }
    for (const [what, headers, body] of tries) {
      guard("a proof upload");
      const r = await send(link.url, { method: "PUT", headers: dropLength(headers), body });
      if (r.status < 400) { written.add(keys.stage); throw refused(`B3 (${what})`, `the store accepted it (HTTP ${r.status})`); }
      if ((await store.head(keys.stage)) !== "absent") { written.add(keys.stage); throw refused(`B3 (${what})`, "the store kept an object"); }
    }

    cell = "B5";
    // B5: the right bytes are taken once.
    guard("a proof upload");
    const ok = await send(link.url, { method: "PUT", headers: dropLength(link.headers), body: bytes });
    if (ok.status < 400) written.add(keys.stage);
    if (ok.status !== 200) throw refused("B5", `the right bytes were refused (HTTP ${ok.status})`);
    guard("a proof upload");
    const again = await send(link.url, { method: "PUT", headers: dropLength(link.headers), body: bytes });
    if (again.status < 400) throw refused("B5", "a second use of the link was accepted");

    cell = "B6";
    // B6: the store's own full-object SHA-256 and length.
    const staged = await store.head(keys.stage);
    if (staged === "absent") throw refused("B6", "the upload is not there");
    if (staged.sha256 !== digest || staged.size !== bytes.length) throw refused("B6", "the stored SHA-256 or length differs");
    if (staged.checksumType !== "FULL_OBJECT") throw refused("B6", "the store did not report a FULL_OBJECT SHA-256");

    if (level === "bind") {
      cell = "B7";
      // B7: commit's exact copy, the safe metadata, no tags, and survival after the stage is gone.
      await store.copy(keys.stage, keys.durable, staged.etag, guard);
      written.add(keys.durable);
      const d = await store.head(keys.durable);
      if (d === "absent" || d.sha256 !== digest || d.size !== bytes.length || d.checksumType !== "FULL_OBJECT")
        throw refused("B7", "the copy does not hold the declared bytes");
      if (d.contentType !== SAFE_METADATA.contentType || d.contentDisposition !== SAFE_METADATA.contentDisposition
        || d.cacheControl !== SAFE_METADATA.cacheControl || d.contentEncoding !== undefined || d.tagCount !== 0)
        throw refused("B7", "the copy does not carry the safe metadata");
      await store.remove(keys.stage, guard);
      written.delete(keys.stage);
      if ((await store.head(keys.durable)) === "absent") throw refused("B7", "the copy did not survive the stage's removal");

      cell = "B8";
      // B8: one range, served as 206 with the safe headers; another range or none refused.
      const offset = 100, length = 4096;
      const range = await store.rangeLinkFor(keys.durable, offset, length);
      const g = await send(range.url, { headers: range.headers });
      if (g.status !== 206 || !g.body.equals(bytes.subarray(offset, offset + length))
        || g.headers.get("content-range") !== `bytes ${offset}-${offset + length - 1}/${bytes.length}`)
        throw refused("B8", `the range was not served exactly (HTTP ${g.status})`);
      if (g.headers.get("content-type") !== SAFE_METADATA.contentType || g.headers.get("content-disposition") !== SAFE_METADATA.contentDisposition)
        throw refused("B8", "the range did not carry the safe headers");
      for (const [what, headers] of [["another range", { range: `bytes=0-${length - 1}` }], ["no range", {}]] as const) {
        const x = await send(range.url, { headers });
        if (x.status < 400) throw refused(`B8 (${what})`, `the store served it (HTTP ${x.status})`);
      }
      // The disposition and type come from the stored object; a link edited to override them must fail
      // its signature.
      const edited = new URL(range.url);
      edited.searchParams.set("response-content-disposition", "inline");
      edited.searchParams.set("response-content-type", "text/html");
      const e = await send(edited.toString(), { headers: range.headers });
      if (e.status < 400) throw refused("B8 (an edited disposition)", `the store served it (HTTP ${e.status})`);

      cell = "B9";
      // B9: a link past its lifetime starts no request. A key never written, so only the expiry can
      // refuse it (create-only cannot).
      const fresh = store.proofKeys().stage;
      const shortLived = await store.uploadLinkFor(fresh, digest, bytes.length, 1);
      await new Promise((r) => setTimeout(r, 2100));
      guard("a proof upload");
      const late = await send(shortLived.url, { method: "PUT", headers: dropLength(shortLived.headers), body: bytes });
      if (late.status < 400) { written.add(fresh); throw refused("B9", `an expired link was accepted (HTTP ${late.status})`); }
      if ((await store.head(fresh)) !== "absent") { written.add(fresh); throw refused("B9", "the store kept an object from an expired link"); }
    }
  } catch (e) {
    failure = e;
  }
  let leftovers = 0;
  for (const k of written) await store.remove(k, guard).catch(() => { leftovers++; });
  if (failure !== undefined) {
    const message = (failure as Error)?.message ?? String(failure);
    throw new S3ProofError(message.startsWith(PREFIX) ? message : `${PREFIX}${cell}: ${message}`, leftovers);
  }
  if (leftovers > 0) throw new S3ProofError(`${PREFIX}cleanup: the proof passed`, leftovers);
}

/** B4: a key never written must be provably absent. HEAD answering 404 proves it; a 403 means the
 *  verifier lacks ListBucket, and then an exact-key LIST must answer instead. Otherwise the bind is
 *  refused: without a proven absence, commit could never tell "not arrived" from "no answer". */
async function proveAbsence(store: S3DirectStore, neverWritten: string): Promise<void> {
  try {
    if ((await store.head(neverWritten)) === "absent") return;
    throw refused("B4", "a key never written reads as present");
  } catch (e) {
    if (!(e instanceof S3StoreError) || e.status !== 403) throw e;
  }
  store.useListForAbsence();
  try {
    if ((await store.head(neverWritten)) === "absent") return;
  } catch { /* fall through to the refusal */ }
  throw new Error("artifacts: the store cannot prove an object is absent; grant the verifier ListBucket on the artifact prefixes");
}

function omit(h: Record<string, string>, key: string): Record<string, string> {
  const { [key]: _drop, ...rest } = h;
  return rest;
}

/** fetch sets content-length from the body; a header that disagrees is sent through `duplex` by
 *  nobody, so the length cells change the body and keep the header out. */
function dropLength(h: Record<string, string>): Record<string, string> { return omit(h, "content-length"); }
