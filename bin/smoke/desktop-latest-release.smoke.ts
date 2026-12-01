// On Linux, Check now asks the bridge for the newest released version. The bridge reads the
// release feed itself and answers before it looks for the background service, so the check works with the
// service stopped or never set up. Every failure is one plain sentence, never "daemon".
import strictAssert from "node:assert/strict";
import { countedAssert, emitSentinel } from "./sentinel.mjs";
const counted = countedAssert(strictAssert);
const assert: typeof strictAssert = counted.assert as typeof strictAssert;
import { Readable, Writable } from "node:stream";
import { parseDesktopRequest, runDesktopBridge } from "../daemon/desktop.js";
import { DESKTOP_FEED, FEED_FAILURE, FEED_HOSTS, feedVersion, readLatestRelease } from "../daemon/desktop-latest.js";

const at = () => 1_800_000_000_000;
/** A scripted network: each address answers once, in order, and anything unscripted fails the cell. */
const network = (routes: Record<string, { status?: number; location?: string; body?: string }>, seen: string[] = []): typeof fetch => async (input, options) => {
  const address = String(input);
  seen.push(address);
  assert.equal((options as RequestInit).redirect, "manual", "redirects are followed by hand, never by fetch");
  const route = routes[address];
  assert.ok(route, `unscripted address read: ${address}`);
  return new Response(route.body ?? "", { status: route.status ?? 200, headers: route.location ? { location: route.location } : {} });
};
const feed = (version: string) => JSON.stringify({ version, platforms: {} });
const TAG = "https://github.com/Cotal-AI/Cotal/releases/download/v0.186.0/desktop-latest.json";
const ASSET = "https://release-assets.githubusercontent.com/github-production-release-asset/1/abc";
const answer = (body: string, init: { status?: number } = {}) => network({ [DESKTOP_FEED]: { body, status: init.status } });

// The request is closed: no fields, and the feed address is never supplied by the window.
assert.deepEqual(parseDesktopRequest({ op: "update-latest" }), { op: "update-latest" });
assert.throws(() => parseDesktopRequest({ op: "update-latest", url: "https://evil.example/feed.json" }));

// The feed's version, and only a plain x.y.z one.
assert.equal(feedVersion(JSON.stringify({ version: "0.185.4", platforms: {} })), "0.185.4");
for (const bad of ["not json", "{}", "null", JSON.stringify({ version: "v0.185.4" }), JSON.stringify({ version: "0.185" }), JSON.stringify({ version: "0.185.4-rc1" }), JSON.stringify({ version: 185 })]) {
  assert.equal(feedVersion(bad), undefined, bad);
}

// The read: a version, or the sentence for what went wrong.
assert.deepEqual(await readLatestRelease(answer(feed("0.186.0")), at), { version: "0.186.0", checkedAt: at() });
// GitHub's real chain: latest -> the tag's download -> its asset store. Every hop is checked.
const seen: string[] = [];
assert.deepEqual(await readLatestRelease(network({
  [DESKTOP_FEED]: { status: 302, location: TAG },
  [TAG]: { status: 302, location: ASSET },
  [ASSET]: { body: feed("0.186.0") },
}, seen), at), { version: "0.186.0", checkedAt: at() }, "GitHub's two redirects are followed");
assert.deepEqual(seen, [DESKTOP_FEED, TAG, ASSET]);
assert.deepEqual(FEED_HOSTS, ["github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com"]);
// Nothing a redirect names can take the read anywhere else.
for (const [label, location] of [
  ["plain http", "http://github.com/Cotal-AI/Cotal/releases/download/v0.186.0/desktop-latest.json"],
  ["another host", "https://evil.example/desktop-latest.json"],
  ["a look-alike host", "https://github.com.evil.example/x"],
  ["credentials in the address", "https://user:pass@github.com/x"],
  ["another port", "https://github.com:8443/x"],
  ["a loopback address", "https://127.0.0.1/x"],
  ["a file", "file:///etc/passwd"],
] as const) {
  const hops: string[] = [];
  assert.deepEqual(await readLatestRelease(network({ [DESKTOP_FEED]: { status: 302, location } }, hops), at), { failure: FEED_FAILURE.unreadable, checkedAt: at() }, label);
  assert.deepEqual(hops, [DESKTOP_FEED], `${label}: never read`);
}
assert.deepEqual(await readLatestRelease(network({ [DESKTOP_FEED]: { status: 302 } }), at), { failure: FEED_FAILURE.unreadable, checkedAt: at() }, "a redirect with no Location");
const loop = Object.fromEntries([0, 1, 2, 3, 4].map(n => [n === 0 ? DESKTOP_FEED : `https://github.com/hop/${n}`, { status: 302, location: `https://github.com/hop/${n + 1}` }]));
const looped: string[] = [];
assert.deepEqual(await readLatestRelease(network(loop, looped), at), { failure: FEED_FAILURE.unreadable, checkedAt: at() }, "more than three redirects");
assert.equal(looped.length, 4, "the first read and three redirects, then it stops");
assert.deepEqual(await readLatestRelease(async () => { throw new TypeError("fetch failed"); }, at), { failure: FEED_FAILURE.unreachable, checkedAt: at() });
assert.deepEqual(await readLatestRelease(answer("Not Found", { status: 404 }), at), { failure: FEED_FAILURE.answered, checkedAt: at() });
assert.deepEqual(await readLatestRelease(answer("<html>"), at), { failure: FEED_FAILURE.unreadable, checkedAt: at() });
assert.deepEqual(await readLatestRelease(answer(" ".repeat(300 * 1024)), at), { failure: FEED_FAILURE.unreadable, checkedAt: at() }, "an oversized body is not read to the end");
// The cap counts bytes: 100 K three-byte characters are 100 K UTF-16 units but 300 KiB on the wire.
const wide = "\u20ac".repeat(100 * 1024);
assert.ok(wide.length < 256 * 1024 && Buffer.byteLength(wide) > 256 * 1024);
assert.deepEqual(await readLatestRelease(answer(wide), at), { failure: FEED_FAILURE.unreadable, checkedAt: at() }, "the cap is in bytes, not UTF-16 units");
assert.deepEqual(await readLatestRelease(answer(JSON.stringify({ version: "0.186.0", notes: "x".repeat(250 * 1024) })), at), { version: "0.186.0", checkedAt: at() }, "a feed just under the cap is read");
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
globalThis.fetch = answer(feed("0.186.0"));
try {
  let output = "";
  await runDesktopBridge({ version: "0.185.4", resolveTarget: () => { throw new Error("update-latest must not look for the background service"); },
    input: Readable.from([`${JSON.stringify({ op: "update-latest" })}\n`]),
    output: new Writable({ write(chunk, _encoding, done) { output += chunk.toString(); done(); } }),
  });
  const reply = JSON.parse(output);
  assert.equal(reply.ok, true, output);
  assert.equal(reply.result.version, "0.186.0");
  assert.equal(typeof reply.result.checkedAt, "number");
} finally { globalThis.fetch = realFetch; }

emitSentinel({ passed: counted.cells(), failed: 0 });
