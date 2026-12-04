// Installer-only checks use the public release record without resolving the background service.
import strictAssert from "node:assert/strict";
import { countedAssert, emitSentinel } from "./sentinel.mjs";
const counted = countedAssert(strictAssert);
const assert: typeof strictAssert = counted.assert as typeof strictAssert;
import { Readable, Writable } from "node:stream";
import { parseDesktopRequest, runDesktopBridge } from "../daemon/desktop.js";
import { FEED_FAILURE, readLatestRelease, readReleaseAssets } from "../daemon/desktop-latest.js";

const at = () => 1_800_000_000_000;
const latest = "https://api.github.com/repos/Cotal-AI/Cotal/releases/latest";
const tagged = "https://api.github.com/repos/Cotal-AI/Cotal/releases/tags/v0.186.0";
const name = "Cotal_0.186.0_aarch64.dmg";
const url = `https://github.com/Cotal-AI/Cotal/releases/download/v0.186.0/${name}`;
const release = { tag_name: "v0.186.0", draft: false, prerelease: false, assets: [
  null, { name: "not-uploaded", browser_download_url: "https://example.com/file", state: "open" },
  { name, browser_download_url: url, state: "uploaded" },
] };
const assets = [{ name, url }];
const answer = (body: string, init: ResponseInit = {}, endpoint = latest): typeof fetch => async (input, options) => {
  assert.equal(String(input), endpoint);
  assert.equal(options?.redirect, "error", "release metadata never follows a redirect");
  return new Response(body, init);
};

// The request is closed: no fields, and the feed address is never supplied by the window.
assert.deepEqual(parseDesktopRequest({ op: "update-latest" }), { op: "update-latest" });
assert.throws(() => parseDesktopRequest({ op: "update-latest", url: "https://evil.example/feed.json" }));

assert.deepEqual(await readLatestRelease(answer(JSON.stringify(release)), at), { version: "0.186.0", assets, checkedAt: at() }, "no updater manifest is required");
for (const bad of ["not json", "{}", "null", ...[
  { tag_name: "0.186.0" }, { tag_name: "v0.186.0-rc1" }, { tag_name: `v${"1".repeat(65)}.0.0` }, { tag_name: 186 },
  { draft: true }, { prerelease: true }, { assets: null },
].map(fields => JSON.stringify({ ...release, ...fields }))]) {
  assert.deepEqual(await readLatestRelease(answer(bad), at), { failure: FEED_FAILURE.unreadable, checkedAt: at() }, bad);
}
assert.deepEqual(await readLatestRelease(answer("", { status: 302, headers: { Location: "https://evil.example/" } }), at), { failure: FEED_FAILURE.answered, checkedAt: at() });
assert.deepEqual(await readLatestRelease(async () => { throw new TypeError("fetch failed"); }, at), { failure: FEED_FAILURE.unreachable, checkedAt: at() });
assert.deepEqual(await readLatestRelease(answer("Not Found", { status: 404 }), at), { failure: FEED_FAILURE.answered, checkedAt: at() });
assert.deepEqual(await readLatestRelease(answer("<html>"), at), { failure: FEED_FAILURE.unreadable, checkedAt: at() });
assert.deepEqual(await readLatestRelease(answer(" ".repeat(300 * 1024)), at), { failure: FEED_FAILURE.unreadable, checkedAt: at() }, "an oversized body is not read to the end");
// The cap counts bytes: 100 K three-byte characters are 100 K UTF-16 units but 300 KiB on the wire.
const wide = "\u20ac".repeat(100 * 1024);
assert.ok(wide.length < 256 * 1024 && Buffer.byteLength(wide) > 256 * 1024);
assert.deepEqual(await readLatestRelease(answer(wide), at), { failure: FEED_FAILURE.unreadable, checkedAt: at() }, "the cap is in bytes, not UTF-16 units");
assert.deepEqual(await readLatestRelease(answer(JSON.stringify({ ...release, body: "x".repeat(250 * 1024) })), at), { version: "0.186.0", assets, checkedAt: at() }, "a release just under the cap is read");
const manyAssets = Array.from({ length: 1000 }, () => ({ name, browser_download_url: url, state: "uploaded" }));
assert.deepEqual(await readLatestRelease(answer(JSON.stringify({ ...release, assets: manyAssets })), at), { failure: FEED_FAILURE.unreadable, checkedAt: at() }, "the result fits the native bridge frame");
for (const sentence of Object.values(FEED_FAILURE)) assert.doesNotMatch(sentence, /daemon/i);

// One time limit covers every hop and the body. A feed that never answers, and one that stops partway through
// its body, both end at the limit as unreachable. The real limit is 15 s; the cells pass a short one. A real read
// holds a socket open while it waits; these stand-ins hold none, so a plain timer keeps the process alive meanwhile.
const awake = setInterval(() => {}, 1_000);
const stalled: typeof fetch = async (_input, options) => new Promise((_resolve, reject) => {
  const signal = (options as RequestInit).signal!;
  signal.addEventListener("abort", () => reject(signal.reason), { once: true });
});
let started = Date.now();
assert.deepEqual(await readLatestRelease(stalled, at, 200), { failure: FEED_FAILURE.unreachable, checkedAt: at() }, "a feed that never answers");
assert.ok(Date.now() - started < 5_000, "it ends at the time limit, not later");
const trickle: typeof fetch = async (_input, options) => {
  const signal = (options as RequestInit).signal!;
  const body = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode("{\"version\":")); signal.addEventListener("abort", () => controller.error(signal.reason), { once: true }); },
  });
  return new Response(body, { status: 200 });
};
started = Date.now();
assert.deepEqual(await readLatestRelease(trickle, at, 200), { failure: FEED_FAILURE.unreachable, checkedAt: at() }, "a body that stops partway");
assert.ok(Date.now() - started < 5_000, "the body is bounded by the same time limit");
clearInterval(awake);

// The real bridge answers before it looks for the service: resolveTarget is never called, so this works
// with the service stopped or never set up. The global fetch stands in for the network.
const realFetch = globalThis.fetch;
globalThis.fetch = answer(JSON.stringify(release));
try {
  let output = "";
  await runDesktopBridge({ version: "0.185.4", resolveTarget: () => { throw new Error("update-latest must not look for the background service"); },
    input: Readable.from([`${JSON.stringify({ op: "update-latest" })}\n`]),
    output: new Writable({ write(chunk, _encoding, done) { output += chunk.toString(); done(); } }),
  });
  const reply = JSON.parse(output);
  assert.equal(reply.ok, true, output);
  assert.equal(reply.result.version, "0.186.0");
  assert.deepEqual(reply.result.assets, assets);
  assert.equal(typeof reply.result.checkedAt, "number");
  globalThis.fetch = answer(JSON.stringify(release), {}, tagged);
  assert.deepEqual(await readReleaseAssets("0.186.0"), assets);
  globalThis.fetch = answer(JSON.stringify({ ...release, tag_name: "v0.187.0" }), {}, tagged);
  await assert.rejects(readReleaseAssets("0.186.0"), { message: FEED_FAILURE.unreadable });
} finally { globalThis.fetch = realFetch; }

emitSentinel({ passed: counted.cells(), failed: 0 });
