/**
 * The `artifacts` contract at revision 3 and the client's direct leg, against a local HTTP stub that
 * stands in for a store: no broker, no daemon, no store server.
 *
 *  - the schemas: `accept` is closed to `["link"]`; `fetch-chunk` answers one of two closed shapes;
 *  - `withAccept`: a revision 2 contract's pre-send refusal of `accept` is retried once without it, and
 *    no other refusal is;
 *  - `putArtifact` on the direct path: a dropped PUT reply, a `412` and a network error each end in the
 *    commit's answer; a definite `403` surfaces as "the store refused the upload (HTTP 403)";
 *  - `fetchArtifact` by range links: a redirect, a `200`, a wrong `Content-Range`, an over-long body and
 *    a short body are each refused; a `404` says the store no longer holds the bytes; no error carries
 *    the link;
 *  - a file too large to hold: `putArtifact` reads a source in pieces, twice, and sends nothing after the store
 *    has answered or after the source gave other bytes; a commit that may succeed later is asked for again;
 *    `fetchArtifactTo` hands on each piece, asks for a lost one again and rejects a wrong digest at the end;
 *  - cancelling: an abort while a range link hangs, an abort between chunks, and an already-aborted
 *    signal each reject with the signal's reason and send nothing more;
 *  - the material fingerprint and kinds a direct store declares: two lists that a separator-joined
 *    form would confuse digest differently, and a kind list must be non-empty, unique and kind names.
 */
import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  ARTIFACTS_CONTRACTS, ARTIFACTS_FETCH_BEGIN_COMMAND, ARTIFACTS_FETCH_CHUNK_COMMAND, ARTIFACTS_PUT_BEGIN_COMMAND, ARTIFACTS_PUT_CHUNK_COMMAND, ARTIFACTS_PUT_COMMIT_COMMAND,
} from "../src/artifacts-contract.js";
import { beginPut, commitPut, fetchArtifact, fetchArtifactTo, putArtifact, type ArtifactsCaller } from "../src/artifacts-client.js";
import { ARTIFACT_SOURCE_READ_MAX, type ArtifactSource } from "../src/artifact-source.js";
import { EP_UNDECLARED_ARG, EpEnvelopeError } from "../src/endpoint-error.js";
import { artifactMaterialFingerprint, isArtifactStoreMaterialKinds } from "../src/artifact-store.js";

let passed = 0, failed = 0;
const check = (name: string, ok: boolean, extra?: unknown) => {
  if (ok) { passed++; console.log(`  ✓ ${name}`); } else { failed++; console.log(`  ✗ FAIL: ${name}`, extra ?? ""); }
};
const sha = (b: Uint8Array) => `sha256:${createHash("sha256").update(b).digest("hex")}`;
const err = async (p: Promise<unknown>) => p.then(() => "ok", (e: Error & { code?: string }) => `${e.code ?? ""}: ${e.message}`);

// ---- schemas ----
const v = (command: string, dir: "input" | "output", value: unknown) => ARTIFACTS_CONTRACTS[command]![dir].validate(value) as boolean;
const d = sha(new Uint8Array([1]));
check("put-begin takes accept [\"link\"] and refuses any other accept",
  v(ARTIFACTS_PUT_BEGIN_COMMAND, "input", { name: "n", mediaType: "x/y", size: 1, digest: d, accept: ["link"] })
    && !v(ARTIFACTS_PUT_BEGIN_COMMAND, "input", { name: "n", mediaType: "x/y", size: 1, digest: d, accept: ["data"] })
    && !v(ARTIFACTS_PUT_BEGIN_COMMAND, "input", { name: "n", mediaType: "x/y", size: 1, digest: d, accept: ["link", "link"] }));
const link = { url: "https://store.invalid/k?signature=x", headers: { range: "bytes=0-0" }, expiresAt: "2026-12-06T00:00:00Z" };
check("fetch-chunk answers inline data or a link, and not both, and nothing else",
  v(ARTIFACTS_FETCH_CHUNK_COMMAND, "output", { data: "", complete: true })
    && v(ARTIFACTS_FETCH_CHUNK_COMMAND, "output", { link, length: 1, complete: true })
    && !v(ARTIFACTS_FETCH_CHUNK_COMMAND, "output", { data: "", link, length: 1, complete: true })
    && !v(ARTIFACTS_FETCH_CHUNK_COMMAND, "output", { link: { ...link, extra: 1 }, length: 1, complete: true })
    && !v(ARTIFACTS_FETCH_CHUNK_COMMAND, "output", { link, length: 9 * 1024 * 1024, complete: true }));
check("put-begin answers an upload link only in the closed link shape",
  v(ARTIFACTS_PUT_BEGIN_COMMAND, "output", { uploadId: "a".repeat(32), upload: link })
    && !v(ARTIFACTS_PUT_BEGIN_COMMAND, "output", { uploadId: "a".repeat(32), upload: { url: "ftp://x", headers: {}, expiresAt: "x" } }));

// ---- a stub store: each request is answered as the next test says ----
type Handler = (req: IncomingMessage, body: Buffer, res: ServerResponse) => void;
let handler: Handler = (_q, _b, res) => { res.statusCode = 500; res.end(); };
/** Set for a store that answers without waiting for the body. */
let early: ((req: IncomingMessage, res: ServerResponse) => void) | undefined;
const server = createServer((req, res) => {
  if (early !== undefined) return early(req, res);
  const parts: Buffer[] = [];
  req.on("data", (c: Buffer) => parts.push(c));
  req.on("end", () => handler(req, Buffer.concat(parts), res));
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const secretUrl = (path: string) => `${base}${path}?signature=SECRETSIG`;

/** A fake endpoint: the daemon side of put and fetch, scripted. */
function fakeEndpoint(opts: {
  begin?: (args: Record<string, unknown>) => unknown;
  commit?: () => unknown;
  head?: { size: number };
  chunk?: (args: Record<string, unknown>) => unknown;
}): ArtifactsCaller & { calls: { command: string; args: Record<string, unknown> }[] } {
  const calls: { command: string; args: Record<string, unknown> }[] = [];
  return {
    space: "s", calls,
    async invokeService(_endpoint, command, args = {}, callOpts) {
      calls.push({ command, args });
      // A revision 2 daemon takes the bytes by put-chunk; the client sizes each chunk through fitArgs.
      if (command === ARTIFACTS_PUT_CHUNK_COMMAND) {
        const sent = callOpts?.fitArgs?.((a: Record<string, unknown>) => JSON.stringify(a).length, 1 << 20) as { data: string } | undefined;
        return { reply: { ok: true, data: { received: Buffer.from(sent?.data ?? "", "base64").length } } } as never;
      }
      try {
        const data = command === ARTIFACTS_PUT_BEGIN_COMMAND ? opts.begin?.(args)
          : command === ARTIFACTS_PUT_COMMIT_COMMAND ? opts.commit?.()
          : command === ARTIFACTS_FETCH_BEGIN_COMMAND ? { name: "f", mediaType: "x/y", ...opts.head }
          : opts.chunk?.(args);
        return { reply: { ok: true, data } } as never;
      } catch (e) {
        if (e instanceof EpEnvelopeError) throw e;
        const x = e as { code: string; message: string };
        return { reply: { ok: false, error: { code: x.code, message: x.message, outcome: "not-executed" } } } as never;
      }
    },
  };
}

// ---- withAccept: a revision 2 contract's pre-send refusal of `accept` ----
{
  let first = true;
  const small = new Uint8Array([1, 2, 3]);
  const ep = fakeEndpoint({
    begin: (args) => {
      if (first && "accept" in args) { first = false; throw new EpEnvelopeError("bad-request", "args do not match the contract", [{ kind: EP_UNDECLARED_ARG, property: "accept" }], "not-executed"); }
      return { uploadId: "a".repeat(32) };
    },
    commit: () => ({ digest: sha(small), size: small.length }),
  });
  const r = await err(putArtifact(ep, small, { name: "f", mediaType: "x/y" }));
  const begins = ep.calls.filter((c) => c.command === ARTIFACTS_PUT_BEGIN_COMMAND);
  check("a revision 2 contract's pre-send refusal of accept is retried once without it, then puts by chunks",
    r === "ok" && begins.length === 2 && "accept" in begins[0]!.args && !("accept" in begins[1]!.args)
      && ep.calls.some((c) => c.command === ARTIFACTS_PUT_CHUNK_COMMAND), { r, begins: begins.map((b) => Object.keys(b.args)) });
}
{
  const ep = fakeEndpoint({ begin: () => { throw new EpEnvelopeError("bad-request", "something else", [{ kind: EP_UNDECLARED_ARG, property: "size" }], "not-executed"); } });
  await err(putArtifact(ep, new Uint8Array([1]), { name: "f", mediaType: "x/y" }));
  check("any other refusal is not retried", ep.calls.filter((c) => c.command === ARTIFACTS_PUT_BEGIN_COMMAND).length === 1);
}

{
  // A caller in front of the call layer that answers put-chunk without sizing it: the client refuses
  // instead of looping on a chunk that carried nothing.
  const ep: ArtifactsCaller = {
    space: "s",
    async invokeService(_e, command) {
      if (command === ARTIFACTS_PUT_BEGIN_COMMAND) return { reply: { ok: true, data: { uploadId: "e".repeat(32) } } } as never;
      return { reply: { ok: true, data: { received: 0 } } } as never;
    },
  };
  const r = await err(putArtifact(ep, new Uint8Array(1000), { name: "f", mediaType: "x/y" }));
  check("a put-chunk that carried no byte ends the put with a named refusal, not a loop", /carried no byte/.test(r), r);
}

// ---- putArtifact: what happened at the store is decided by commit ----
const bytes = randomBytes(5000);
const digest = sha(bytes);
const upload = () => ({ url: secretUrl("/put"), headers: { "x-content-sha256": "x", "content-length": String(bytes.length), "if-none-match": "*", "content-type": "application/octet-stream" }, expiresAt: new Date(Date.now() + 60_000).toISOString() });
const receipt = { digest, size: bytes.length };
for (const [label, answer] of [
  ["a dropped PUT reply", (_q: IncomingMessage, _b: Buffer, res: ServerResponse) => res.socket?.destroy()],
  ["a 412", (_q: IncomingMessage, _b: Buffer, res: ServerResponse) => { res.statusCode = 412; res.end(); }],
] as const) {
  handler = answer as Handler;
  const ep = fakeEndpoint({ begin: () => ({ uploadId: "b".repeat(32), upload: upload() }), commit: () => receipt });
  const r = await putArtifact(ep, bytes, { name: "f", mediaType: "x/y" }).then((x) => x, (e: Error) => e.message);
  check(`after ${label} the client commits, and the commit decides`, JSON.stringify(r) === JSON.stringify(receipt) && ep.calls.some((c) => c.command === ARTIFACTS_PUT_COMMIT_COMMAND), r);
}
{
  let sent = 0;
  handler = (_q, b, res) => { sent = b.length; res.statusCode = 403; res.end("<error>the signature does not match</error>"); };
  const ep = fakeEndpoint({ begin: () => ({ uploadId: "c".repeat(32), upload: upload() }), commit: () => { throw { code: "failed-precondition", message: "put-commit: the upload has not arrived at the store; send it, then commit again" }; } });
  const r = await err(putArtifact(ep, bytes, { name: "f", mediaType: "x/y" }));
  check("a definite 403 from the store surfaces with its status, not as 'not arrived', and never with the link",
    sent === bytes.length && /the store refused the upload \(HTTP 403\)/.test(r) && !/not arrived|SECRETSIG|127\.0\.0\.1/.test(r), r);
}
{
  const ep = fakeEndpoint({ begin: () => ({ uploadId: "d".repeat(32), upload: { ...upload(), url: "http://127.0.0.1:1/put?signature=SECRETSIG" } }), commit: () => receipt });
  const r = await putArtifact(ep, bytes, { name: "f", mediaType: "x/y" }).then((x) => JSON.stringify(x), (e: Error) => e.message);
  check("a network error on the PUT goes to commit, which decides", r === JSON.stringify(receipt), r);
}

// ---- fetchArtifact by range links ----
const content = randomBytes(3000);
const cdigest = sha(content);
const rangeOf = (off: number, len: number) => ({ link: { url: secretUrl("/get"), headers: { range: `bytes=${off}-${off + len - 1}` }, expiresAt: "x" }, length: len, complete: off + len >= content.length });
const fetchWith = async (answer: Handler) => {
  handler = answer;
  const ep = fakeEndpoint({ head: { size: content.length }, chunk: (a) => rangeOf(a.offset as number, Math.min(1000, content.length - (a.offset as number))) });
  return err(fetchArtifact(ep, cdigest, "c").then((r) => { if (sha(r.bytes) !== cdigest) throw new Error("wrong bytes"); }));
};
const ranged = (status = 206, mutate?: (res: ServerResponse, from: number, to: number) => Buffer | void): Handler => (req, _b, res) => {
  const m = /bytes=(\d+)-(\d+)/.exec(String(req.headers.range))!;
  const from = Number(m[1]), to = Number(m[2]);
  res.statusCode = status;
  res.setHeader("content-type", "application/octet-stream");
  res.setHeader("content-disposition", "attachment");
  res.setHeader("content-range", `bytes ${from}-${to}/${content.length}`);
  const body = mutate?.(res, from, to) ?? content.subarray(from, to + 1);
  res.end(body);
};
check("a well-behaved store: the whole artifact arrives by range links and the digest verifies", (await fetchWith(ranged())) === "ok");
const refusals: [string, Handler, RegExp][] = [
  ["a redirect", (_q, _b, res) => { res.statusCode = 302; res.setHeader("location", `${base}/elsewhere`); res.end(); }, /HTTP 302|did not answer/],
  ["a 200 for a range", ranged(200), /HTTP 200/],
  ["another Content-Range", ranged(206, (res, from, to) => { res.setHeader("content-range", `bytes ${from + 1}-${to + 1}/${content.length}`); }), /another range/],
  ["more than the range", ranged(206, (_res, from, to) => Buffer.concat([content.subarray(from, to + 1), Buffer.alloc(10)])), /more than the range/],
  ["less than the range", ranged(206, (_res, from, to) => content.subarray(from, to)), /less than the range/],
  ["the wrong type", ranged(206, (res) => { res.setHeader("content-type", "text/html"); }), /safe headers/],
  ["a 404", (_q, _b, res) => { res.statusCode = 404; res.end(); }, /no longer holds the bytes/],
];
for (const [label, answer, want] of refusals) {
  const r = await fetchWith(answer);
  check(`fetch refuses ${label}, by name, with no link in the error`, want.test(r) && !/SECRETSIG|signature=/.test(r), r);
}

// ---- a link whose time is over when the store gets it ----
{
  const over = "<Error><Code>AccessDenied</Code><Message>Request has expired</Message><X-Amz-Expires>30</X-Amz-Expires></Error>";
  const refusing = (from: string, times: number, body = over): Handler => (req, b, res) => {
    if (times > 0 && String(req.headers.range).startsWith(from)) { times--; res.statusCode = 403; res.end(body); return; }
    ranged()(req, b, res);
  };
  const seen = new Set<string>();
  let refused = 0;
  const run = async (answer: Handler, right = () => true) => {
    handler = answer;
    const asked: unknown[] = [];
    const ep = fakeEndpoint({ head: { size: content.length }, chunk: (a) => {
      asked.push(a.offset);
      if (!right()) throw { code: "permission-denied", message: "fetch-chunk: not authorized for that channel" };
      return rangeOf(a.offset as number, Math.min(1000, content.length - (a.offset as number)));
    } });
    const r = await err(fetchArtifact(ep, cdigest, "c"));
    return { r, asked: JSON.stringify(asked) };
  };
  const once = await run(refusing("bytes=1000-", 1));
  check("a piece whose link was over is asked for again, and the file arrives whole", once.r === "ok" && once.asked === "[0,1000,1000,2000]", once);
  const each = await run((req, b, res) => { seen.add(String(req.headers.range)); if (seen.size > refused) { refused = seen.size; res.statusCode = 403; res.end(over); return; } ranged()(req, b, res); });
  check("each piece may be asked for again once", each.r === "ok" && each.asked === "[0,0,1000,1000,2000,2000]", each);
  const always = await run(refusing("bytes=", 9));
  check("a second link that is over ends the download, with no link in the error", always.asked === "[0,0]" && /its time was over/.test(always.r) && !/SECRETSIG|127\.0\.0\.1|Amz/.test(always.r), always);
  const other = await run(refusing("bytes=", 1, "<Error><Code>SignatureDoesNotMatch</Code></Error>"));
  check("a link refused for another reason is not asked for again", other.asked === "[0]" && /HTTP 403/.test(other.r) && !/Signature/.test(other.r), other);
  let checks = 0;
  const gone = await run(refusing("bytes=", 1), () => ++checks < 2);
  check("the second link is given only while the right to the file is there", gone.asked === "[0,0]" && /permission-denied: .*not authorized for that channel/.test(gone.r), gone);
}

// ---- a file too large to hold ----
/** A source over `whole` that records each read. From the second pass on it gives what `later` says. */
function sourceOver(whole: Uint8Array, later = (offset: number, length: number) => whole.subarray(offset, offset + length)): ArtifactSource & { reads: { offset: number; length: number }[] } {
  const reads: { offset: number; length: number }[] = [];
  return { size: whole.length, reads, read: async (offset, length) => { const again = reads.some((r) => r.offset === offset); reads.push({ offset, length }); return again ? later(offset, length) : whole.subarray(offset, offset + length); } };
}
const big = randomBytes(5 * ARTIFACT_SOURCE_READ_MAX + 7), bigReceipt = { digest: sha(big), size: big.length };
const bigUpload = () => ({ ...upload(), headers: { "content-type": "application/octet-stream" } });
{
  const source = sourceOver(big);
  let arrived: Buffer = Buffer.alloc(0), length: string | undefined;
  handler = (q, b, res) => { arrived = b; length = q.headers["content-length"]; res.end(); };
  const ep = fakeEndpoint({ begin: () => ({ uploadId: "1".repeat(32), upload: bigUpload() }), commit: () => bigReceipt });
  const r = await putArtifact(ep, source, { name: "f", mediaType: "x/y" });
  const begun = ep.calls[0]!.args;
  check("a source is read in pieces of at most 1 MiB, once for its digest and once to send it, and arrives whole with its length",
    r.digest === bigReceipt.digest && begun.digest === bigReceipt.digest && begun.size === big.length && arrived.equals(big) && length === String(big.length)
      && source.reads.length === 12 && source.reads.every((x) => x.length <= ARTIFACT_SOURCE_READ_MAX), { reads: source.reads, length });
}
{
  const ep = fakeEndpoint({ begin: () => ({ uploadId: "2".repeat(32), upload: bigUpload() }), commit: () => bigReceipt });
  let complete = false;
  handler = () => { complete = true; };
  const shorter = await err(putArtifact(ep, sourceOver(big, (offset, length) => big.subarray(offset, offset + length - 1)), { name: "f", mediaType: "x/y" }));
  const gone = await err(putArtifact(ep, sourceOver(big, () => { throw new Error("the disk went away"); }), { name: "f", mediaType: "x/y" }));
  check("a source that gives fewer bytes, or none, when it is sent ends the put by name, with no whole upload and no commit",
    /the file changed while it was read/.test(shorter) && /the disk went away/.test(gone) && !complete && !ep.calls.some((c) => c.command === ARTIFACTS_PUT_COMMIT_COMMAND), { shorter, gone, complete });
}
{
  // 64 MiB, of which the store wants none.
  const piece = new Uint8Array(ARTIFACT_SOURCE_READ_MAX), reads = new Map<number, number>();
  const source: ArtifactSource = { size: 64 * piece.length, read: async (offset) => { reads.set(offset, (reads.get(offset) ?? 0) + 1); return piece; } };
  early = (_req, res) => { res.statusCode = 403; res.end("<error>no</error>"); };
  const ep = fakeEndpoint({ begin: () => ({ uploadId: "3".repeat(32), upload: bigUpload() }), commit: () => { throw { code: "failed-precondition", message: "put-commit: the upload has not arrived at the store; send it, then commit again" }; } });
  const r = await err(putArtifact(ep, source, { name: "f", mediaType: "x/y" }));
  early = undefined;
  const sent = [...reads.values()].filter((n) => n > 1).length;
  check("when the store refuses before it has the bytes, the rest is not sent, and the refusal carries its status", /the store refused the upload \(HTTP 403\)/.test(r) && sent < 64, { r, sent });
}
for (const [label, answers, want, commits] of [
  ["when no answer came in time, or the store did not answer", [{ code: "deadline-exceeded", message: "no reply" }, { code: "unavailable", message: "put-commit: the store did not answer; retry" }], /^ok$/, 3],
  ["not when the upload has to begin again", [{ code: "unavailable", message: "put-commit: the store changed; begin again" }], /begin again/, 1],
] as const) {
  handler = (_q, _b, res) => { res.end(); };
  const left = [...answers] as { code: string; message: string }[];
  const ep = fakeEndpoint({ begin: () => ({ uploadId: "4".repeat(32), upload: upload() }), commit: () => { const next = left.shift(); if (next) throw next; return receipt; } });
  const r = await err(putArtifact(ep, bytes, { name: "f", mediaType: "x/y" }));
  const n = ep.calls.filter((c) => c.command === ARTIFACTS_PUT_COMMIT_COMMAND).length;
  check(`a commit is asked for again ${label}`, want.test(r) && n === commits, { r, n });
}
{
  // The link was good when the PUT began and is not when its answer is lost. The store has the bytes a little later.
  let puts = 0, commits = 0;
  handler = (_q, _b, res) => { puts++; res.socket?.destroy(); };
  const notYet = { code: "failed-precondition", message: "put-commit: the upload has not arrived at the store; send it, then commit again" };
  const ep = fakeEndpoint({ begin: () => ({ uploadId: "5".repeat(32), upload: { ...upload(), expiresAt: new Date(Date.now() - 1000).toISOString() } }), commit: () => { if (++commits < 3) throw notYet; return receipt; } });
  const r = await err(putArtifact(ep, bytes, { name: "f", mediaType: "x/y" }));
  check("an upload whose answer was lost after its link expired is not sent again, and is committed once the store has it", r === "ok" && puts === 1 && commits === 3, { r, puts, commits });
}
for (const [label, again] of [["refused", undefined], ["cannot be read", () => { throw new Error("the disk went away"); }]] as const) {
  // The first PUT's answer is lost while the link is good. The second comes to nothing, and then the first one lands.
  let puts = 0, commits = 0, passes = 0;
  handler = (_q, _b, res) => { if (++puts === 1) { res.socket?.destroy(); return; } res.statusCode = 403; res.end(); };
  const notYet = { code: "failed-precondition", message: "put-commit: the upload has not arrived at the store; send it, then commit again" };
  const ep = fakeEndpoint({ begin: () => ({ uploadId: "6".repeat(32), upload: upload() }), commit: () => { if (++commits < 4) throw notYet; return receipt; } });
  const source: ArtifactSource = { size: bytes.length, read: async () => { if (++passes > 2) again?.(); return bytes; } };
  const r = await err(putArtifact(ep, source, { name: "f", mediaType: "x/y" }));
  check(`an upload whose answer was lost is still waited for when the second one is ${label}`.replace("is cannot", "cannot"), r === "ok" && passes === 3 && commits === 4 && puts === (again ? 1 : 2), { r, puts, commits, passes });
}
{
  const size = 256 * 1024 * 1024 + 1;
  const ep = fakeEndpoint({ head: { size }, chunk: () => { throw { code: "internal", message: "nothing may be read" }; } });
  const whole = await err(fetchArtifact(ep, cdigest, "c"));
  const short = await err(fetchArtifactTo(fakeEndpoint({ head: { size: content.length + 1 }, chunk: () => ({ data: content.toString("base64"), complete: true }) }), cdigest, "c", () => () => {}));
  const noSize = await err(putArtifact(ep, { size: 1.5, read: async () => bytes }, { name: "f", mediaType: "x/y" }));
  check("fetchArtifact refuses a file too large to hold before it reads any of it, a fetch that ends early is refused, and so is a source without a size in bytes",
    /over the 268435456 bytes that it holds in memory; read the file with fetchArtifactTo/.test(whole) && ep.calls.length === 1 && /ended after 3000 of the 3001 bytes/.test(short) && /1\.5 is not a size/.test(noSize), { whole, short, noSize });
}
{
  // The second range breaks off once.
  let broke = false;
  handler = (req, b, res) => { if (!broke && String(req.headers.range).startsWith("bytes=1000-")) { broke = true; res.socket?.destroy(); return; } ranged()(req, b, res); };
  const ep = fakeEndpoint({ head: { size: content.length }, chunk: (a) => rangeOf(a.offset as number, Math.min(1000, content.length - (a.offset as number))) });
  const pieces: Uint8Array[] = [];
  let head: { name: string; size: number } | undefined;
  const r = await fetchArtifactTo(ep, cdigest, "c", (h) => { head = h; return async (p) => { pieces.push(p); }; });
  const asked = ep.calls.filter((c) => c.command === ARTIFACTS_FETCH_CHUNK_COMMAND).map((c) => c.args.offset);
  check("fetchArtifactTo says what the file is, hands on each piece once and in order, and asks for one that did not arrive again",
    broke && r.size === content.length && head?.size === content.length && Buffer.concat(pieces).equals(content) && pieces.length === 3 && JSON.stringify(asked) === "[0,1000,1000,2000]", { asked, pieces: pieces.length });
}
{
  handler = ranged(206, (_res, from, to) => Buffer.alloc(to - from + 1));
  const ep = fakeEndpoint({ head: { size: content.length }, chunk: (a) => rangeOf(a.offset as number, Math.min(1000, content.length - (a.offset as number))) });
  let taken = 0;
  const r = await err(fetchArtifactTo(ep, cdigest, "c", () => (p) => { taken += p.length; }));
  const full = await err(fetchArtifactTo(ep, cdigest, "c", () => () => { throw new Error("no space left"); }));
  check("fetchArtifactTo rejects bytes of another digest after the last piece, and passes on what the taker throws", /hash to/.test(r) && taken === content.length && /no space left/.test(full), { r, taken, full });
}

// ---- cancelling with a signal ----
{
  // A store that takes the range request and never answers it.
  let ranges = 0;
  const held: ServerResponse[] = [];
  const ctl = new AbortController();
  const reason = new Error("the caller gave up");
  handler = (_q, _b, res) => { ranges++; held.push(res); setTimeout(() => ctl.abort(reason), 50); };
  const ep = fakeEndpoint({ head: { size: content.length }, chunk: (a) => rangeOf(a.offset as number, Math.min(1000, content.length - (a.offset as number))) });
  const started = Date.now();
  const r = await fetchArtifact(ep, cdigest, "c", { signal: ctl.signal }).then(() => "ok", (e: unknown) => e);
  const took = Date.now() - started;
  for (const res of held) res.destroy();
  check("an abort while a range link hangs rejects at once with the signal's reason, and asks for no other range",
    r === reason && took < 5_000 && ranges === 1 && ep.calls.filter((c) => c.command === ARTIFACTS_FETCH_CHUNK_COMMAND).length === 1, { r, took, ranges });
}
{
  // The first fetch-chunk's reply aborts the signal as the client reads it, so the abort lands after that
  // call has settled and before the next one would be sent.
  const ctl = new AbortController();
  const reason = new Error("stop after the first chunk");
  const calls: string[] = [];
  const ep: ArtifactsCaller = {
    space: "s",
    async invokeService(_e, command, args = {}) {
      calls.push(command);
      if (command === ARTIFACTS_FETCH_BEGIN_COMMAND) return { reply: { ok: true, data: { name: "f", mediaType: "x/y", size: content.length } } } as never;
      const offset = args.offset as number;
      const data = { data: content.subarray(offset, offset + 1000).toString("base64"), complete: false };
      return { get reply() { ctl.abort(reason); return { ok: true, data }; } } as never;
    },
  };
  const r = await fetchArtifact(ep, cdigest, "c", { signal: ctl.signal }).then(() => "ok", (e: unknown) => e);
  check("an abort between chunks rejects with the signal's reason and sends no further fetch-chunk",
    r === reason && calls.filter((c) => c === ARTIFACTS_FETCH_CHUNK_COMMAND).length === 1, { r, calls });
}
{
  // A fetch-chunk that never answers: the abort does not wait for it.
  const ctl = new AbortController();
  const reason = new Error("stop while the chunk is in flight");
  const calls: string[] = [];
  const ep: ArtifactsCaller = {
    space: "s",
    async invokeService(_e, command) {
      calls.push(command);
      if (command === ARTIFACTS_FETCH_BEGIN_COMMAND) return { reply: { ok: true, data: { name: "f", mediaType: "x/y", size: content.length } } } as never;
      setTimeout(() => ctl.abort(reason), 20);
      return new Promise<never>(() => {});
    },
  };
  const r = await fetchArtifact(ep, cdigest, "c", { signal: ctl.signal }).then(() => "ok", (e: unknown) => e);
  check("an abort while a fetch-chunk is in flight rejects with the signal's reason without waiting for its reply",
    r === reason && calls.filter((c) => c === ARTIFACTS_FETCH_CHUNK_COMMAND).length === 1, { r, calls });
}
{
  const reason = new Error("aborted before the call");
  const signal = AbortSignal.abort(reason);
  const ep = fakeEndpoint({ begin: () => ({ uploadId: "f".repeat(32) }), commit: () => receipt, head: { size: content.length } });
  const got = await Promise.all([
    beginPut(ep, { name: "f", mediaType: "x/y", size: bytes.length, digest }, { signal }),
    commitPut(ep, "f".repeat(32), { signal }),
    fetchArtifact(ep, cdigest, "c", { signal }),
  ].map((p) => p.then(() => "ok", (e: unknown) => e)));
  check("an already-aborted signal makes beginPut, commitPut and fetchArtifact reject with its reason without calling the endpoint",
    got.every((e) => e === reason) && ep.calls.length === 0, { got, calls: ep.calls });
}

// ---- the material fingerprint and kinds ----
check("the fingerprint frames each part: [\"a\\0b\",\"c\"] and [\"a\",\"b\\0c\"] as kinds or as bytes never digest the same",
  artifactMaterialFingerprint([["k", "a\0b"], ["l", "c"]]) !== artifactMaterialFingerprint([["k", "a"], ["l", "b\0c"]])
  && artifactMaterialFingerprint([["a\0b", "x"]]) !== artifactMaterialFingerprint([["a", "\0bx"]])
  && artifactMaterialFingerprint([["k", "ab"]]) !== artifactMaterialFingerprint([["ka", "b"]]));
check("the fingerprint depends on the order and the count of entries, and is stable",
  artifactMaterialFingerprint([["a", "1"], ["b", "2"]]) !== artifactMaterialFingerprint([["b", "2"], ["a", "1"]])
  && artifactMaterialFingerprint([]) !== artifactMaterialFingerprint([["", ""]])
  && artifactMaterialFingerprint([["a", "1"]]) === artifactMaterialFingerprint([["a", "1"]]));
check("a store's material kinds are non-empty, unique kind names with no path in them",
  isArtifactStoreMaterialKinds(["x.json"]) && !isArtifactStoreMaterialKinds([]) && !isArtifactStoreMaterialKinds(["a", "a"])
  && !isArtifactStoreMaterialKinds(["../binding"]) && !isArtifactStoreMaterialKinds(["a/b"]) && !isArtifactStoreMaterialKinds(["store-binding", "A"]));

server.close();
console.log(`artifacts-direct-client: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exitCode = 1;
