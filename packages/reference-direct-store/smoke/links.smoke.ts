/**
 * The reference direct store refuses what a real direct store must refuse, so the suites that use it
 * test the daemon against enforced rules: an upload link takes only its signed bytes, once, before it
 * expires and unedited; a range link serves exactly its range; absence is proven, and a stopped server
 * answers nothing rather than "absent". Run: pnpm --filter @cotal-ai/reference-direct-store test
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registry, ARTIFACT_STORE_KIND, type ArtifactStore } from "@cotal-ai/core";
import { ReferenceDirect, ReferenceObjectServer, referenceConfigId, REFERENCE_DIRECT_STORE, SAFE_METADATA } from "../src/index.js";

let passed = 0, failed = 0;
const check = (name: string, ok: boolean, detail?: unknown): void => {
  if (ok) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ ${name}${detail === undefined ? "" : `: ${JSON.stringify(detail)}`}`); }
};

const root = mkdtempSync(join(tmpdir(), "refstore-"));
const server = new ReferenceObjectServer(root);
const port = await server.start();
const settings = { root, port };
const d = new ReferenceDirect(server, settings, "space-a");
const at = d.at("g1");
const none = () => {};

const put = async (url: string, headers: Record<string, string>, body: Buffer): Promise<number> => {
  const h = { ...headers };
  delete h["content-length"];
  const r = await fetch(url, { method: "PUT", headers: h, body: new Blob([body as Uint8Array<ArrayBuffer>]) });
  await r.arrayBuffer().catch(() => undefined);
  return r.status;
};

try {
  check("importing the package registers the reference-direct store, direct, with one material kind",
    registry.resolve<ArtifactStore>(ARTIFACT_STORE_KIND, REFERENCE_DIRECT_STORE).direct === true
    && JSON.stringify(registry.resolve<ArtifactStore>(ARTIFACT_STORE_KIND, REFERENCE_DIRECT_STORE).materialKinds) === JSON.stringify(["reference-direct.json"]));
  check("the configId names the root and the port", d.configId === referenceConfigId(settings) && d.configId !== referenceConfigId({ root, port: port + 1 }));

  const bytes = randomBytes(10_000);
  const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  const id = "a".repeat(32);
  check("a key never written is proven absent", (await at.staged(id)) === "absent");

  const link = await at.uploadLink(id, digest, bytes.length);
  const other = Buffer.from(bytes); other[5] = other[5]! ^ 1;
  check("the link refuses other bytes of the signed length, and stores nothing", (await put(link.url, link.headers, other)) === 400 && (await at.staged(id)) === "absent");
  check("the link refuses a body one byte shorter", (await put(link.url, link.headers, bytes.subarray(1))) === 400);
  check("the link refuses another checksum header", (await put(link.url, { ...link.headers, "x-content-sha256": "0".repeat(64) }, bytes)) === 403);
  check("the link refuses another content type", (await put(link.url, { ...link.headers, "content-type": "text/html" }, bytes)) === 403);
  check("the link refuses an unsigned extra header", (await put(link.url, { ...link.headers, "x-extra": "1" }, bytes)) === 403);
  const edited = new URL(link.url); edited.searchParams.set("c", Buffer.from(JSON.stringify({ method: "PUT", key: "x", exp: Date.now() + 1e6, sha256: "0", size: 1, contentType: "a" })).toString("base64url"));
  check("an edited link fails its signature", (await put(edited.toString(), link.headers, bytes)) === 403);
  check("the link takes the signed bytes", (await put(link.url, link.headers, bytes)) === 200);
  check("a second use is refused create-only (412)", (await put(link.url, link.headers, bytes)) === 412);
  const staged = await at.staged(id);
  check("the store reports its own full-object SHA-256 and the length",
    staged !== "absent" && staged.sha256 === digest && staged.size === bytes.length && staged.checksumType === "FULL_OBJECT");

  const late = d.uploadLink(`staging/x/g1/${"b".repeat(32)}`, digest, bytes.length, -1);
  check("an expired link is refused", (await put(late.url, late.headers, bytes)) === 403);

  if (staged !== "absent") {
    let refused = false;
    try { await at.copy(id, digest, '"other"', none); } catch { refused = true; }
    check("the copy is conditioned on the source's etag", refused && (await at.durable(digest, id)) === "absent");
    await at.copy(id, digest, staged.etag, none);
  }
  const kept = await at.durable(digest, id);
  check("the copy carries the declared bytes with the safe headers and no encoding",
    kept !== "absent" && kept.sha256 === digest && kept.contentType === SAFE_METADATA.contentType && kept.contentDisposition === SAFE_METADATA.contentDisposition
    && kept.cacheControl === SAFE_METADATA.cacheControl && kept.contentEncoding === undefined && kept.tagCount === 0);

  const r = await at.rangeLink(digest, id, 100, 2000);
  const g = await fetch(r.url, { headers: r.headers });
  const body = Buffer.from(await g.arrayBuffer());
  check("a range link serves exactly its range as 206 with the safe headers",
    g.status === 206 && body.equals(bytes.subarray(100, 2100)) && g.headers.get("content-range") === `bytes 100-2099/${bytes.length}` && g.headers.get("content-disposition") === "attachment");
  const wrong = await fetch(r.url, { headers: { range: "bytes=0-1999" } });
  check("a range link refuses another range", wrong.status === 403);

  const replacement = randomBytes(bytes.length);
  server.replaceBytes(`objects/${createHash("sha256").update("space-a").digest("hex")}/g1/${digest.slice(7)}/${id}`, replacement);
  const after = await at.durable(digest, id);
  check("the possession fault keeps the length and reports the real SHA-256 of the new bytes",
    after !== "absent" && after.size === bytes.length && after.sha256 === `sha256:${createHash("sha256").update(replacement).digest("hex")}`);

  server.faults.stopped = true;
  let threw = false;
  try { await at.staged("c".repeat(32)); } catch { threw = true; }
  check("a stopped server answers nothing: absence is not reported", threw);
  server.faults.stopped = false;

  let proven = true;
  try { await d.prove("bind", none); } catch (e) { proven = false; console.log((e as Error).message); }
  check("the store's own bind proof passes against its server", proven);
  server.faults.checksumType = "COMPOSITE";
  let named = "";
  try { await d.prove("bind", none); } catch (e) { named = (e as Error).message; }
  check("with a checksum other than full-object, the proof refuses by name", /full-object SHA-256/.test(named), named);
  server.faults.checksumType = undefined;
} finally {
  await server.stop();
  rmSync(root, { recursive: true, force: true });
}

console.log(`reference-direct-store: ${passed} passed, ${failed} failed`);
if (failed > 0 || passed === 0) process.exitCode = 1;
