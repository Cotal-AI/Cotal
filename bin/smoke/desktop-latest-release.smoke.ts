// #11267: on Linux, Check now asks the bridge for the newest released version. The bridge reads the
// release feed itself and answers before it looks for the background service, so the check works with the
// service stopped or never set up. Every failure is one plain sentence, never "daemon".
import strictAssert from "node:assert/strict";
import { countedAssert, emitSentinel } from "./sentinel.mjs";
const counted = countedAssert(strictAssert);
const assert: typeof strictAssert = counted.assert as typeof strictAssert;
import { Readable, Writable } from "node:stream";
import { parseDesktopRequest, runDesktopBridge } from "../daemon/desktop.js";
import { DESKTOP_FEED, FEED_FAILURE, feedVersion, readLatestRelease } from "../daemon/desktop-latest.js";

const at = () => 1_800_000_000_000;
const answer = (body: string, init: { status?: number; url?: string; redirected?: boolean } = {}): typeof fetch => async (input, options) => {
  assert.equal(String(input), DESKTOP_FEED, "only the fixed feed address is read");
  assert.equal((options as RequestInit).redirect, "follow");
  const response = new Response(body, { status: init.status ?? 200 });
  Object.defineProperty(response, "url", { value: init.url ?? DESKTOP_FEED });
  Object.defineProperty(response, "redirected", { value: init.redirected ?? false });
  return response;
};

// The request is closed: no fields, and the feed address is never supplied by the window.
assert.deepEqual(parseDesktopRequest({ op: "update-latest" }), { op: "update-latest" });
assert.throws(() => parseDesktopRequest({ op: "update-latest", url: "https://evil.example/feed.json" }));

// The feed's version, and only a plain x.y.z one.
assert.equal(feedVersion(JSON.stringify({ version: "0.185.4", platforms: {} })), "0.185.4");
for (const bad of ["not json", "{}", "null", JSON.stringify({ version: "v0.185.4" }), JSON.stringify({ version: "0.185" }), JSON.stringify({ version: "0.185.4-rc1" }), JSON.stringify({ version: 185 })]) {
  assert.equal(feedVersion(bad), undefined, bad);
}

// The read: a version, or the sentence for what went wrong.
assert.deepEqual(await readLatestRelease(answer(JSON.stringify({ version: "0.186.0" })), at), { version: "0.186.0", checkedAt: at() });
assert.deepEqual(await readLatestRelease(answer(JSON.stringify({ version: "0.186.0" }), { redirected: true, url: "https://release-assets.githubusercontent.com/x" }), at),
  { version: "0.186.0", checkedAt: at() }, "GitHub's redirect to its asset store is followed");
assert.deepEqual(await readLatestRelease(answer(JSON.stringify({ version: "0.186.0" }), { redirected: true, url: "http://downgraded.example/x" }), at),
  { failure: FEED_FAILURE.unreadable, checkedAt: at() }, "a redirect to plain http is refused");
assert.deepEqual(await readLatestRelease(async () => { throw new TypeError("fetch failed"); }, at), { failure: FEED_FAILURE.unreachable, checkedAt: at() });
assert.deepEqual(await readLatestRelease(answer("Not Found", { status: 404 }), at), { failure: FEED_FAILURE.answered, checkedAt: at() });
assert.deepEqual(await readLatestRelease(answer("<html>"), at), { failure: FEED_FAILURE.unreadable, checkedAt: at() });
assert.deepEqual(await readLatestRelease(answer(" ".repeat(300 * 1024)), at), { failure: FEED_FAILURE.unreadable, checkedAt: at() }, "an oversized body is not read to the end");
for (const sentence of Object.values(FEED_FAILURE)) assert.doesNotMatch(sentence, /daemon/i);

// The real bridge answers before it looks for the service: resolveTarget is never called, so this works
// with the service stopped or never set up. The global fetch stands in for the network.
const realFetch = globalThis.fetch;
globalThis.fetch = answer(JSON.stringify({ version: "0.186.0" }));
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
