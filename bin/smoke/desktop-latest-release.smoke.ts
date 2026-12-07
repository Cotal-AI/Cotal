import strictAssert from "node:assert/strict";
import { Readable, Writable } from "node:stream";
import { parseDesktopRequest, runDesktopBridge } from "../daemon/desktop.js";
import { DESKTOP_FEED, FEED_FAILURE, readLatestRelease } from "../daemon/desktop-latest.js";
import { countedAssert, emitSentinel } from "./sentinel.mjs";

const counted = countedAssert(strictAssert);
const assert: typeof strictAssert = counted.assert as typeof strictAssert;
const at = () => 1_800_000_000_000;
const tag = "https://github.com/Cotal-AI/Cotal/releases/tag/v0.186.0";

function reply(location?: string, status = 302): typeof fetch {
  return async (input, options) => {
    assert.equal(String(input), "https://github.com/Cotal-AI/Cotal/releases/latest");
    assert.equal(String(input), DESKTOP_FEED);
    assert.equal(options?.method, "HEAD", "the release page and assets are never downloaded");
    assert.equal(options?.redirect, "manual", "the only request goes to the fixed Latest URL");
    return new Response(null, { status, headers: location === undefined ? {} : { location } });
  };
}

assert.deepEqual(parseDesktopRequest({ op: "update-latest" }), { op: "update-latest" });
assert.throws(() => parseDesktopRequest({ op: "update-latest", url: "https://example.test/feed.json" }));
assert.throws(() => parseDesktopRequest({ op: "update-check" }));
assert.deepEqual(await readLatestRelease(reply(tag), at), { version: "0.186.0", checkedAt: at() });
assert.deepEqual(await readLatestRelease(reply("/Cotal-AI/Cotal/releases/tag/v0.186.0"), at), { version: "0.186.0", checkedAt: at() });

for (const location of [undefined, `${tag}-rc1`, `${tag}?other=1`, `${tag}#extra`, `${tag}/more`,
  "https://github.com/other/Cotal/releases/tag/v0.186.0", "https://example.test/Cotal-AI/Cotal/releases/tag/v0.186.0",
  tag.replace("https:", "http:"), tag.replace("github.com", "github.com:8443"), tag.replace("github.com", "user:pass@github.com")]) {
  assert.deepEqual(await readLatestRelease(reply(location), at), { failure: FEED_FAILURE.unreadable, checkedAt: at() }, String(location));
}
assert.deepEqual(await readLatestRelease(reply(undefined, 200), at), { failure: FEED_FAILURE.unreadable, checkedAt: at() });
assert.deepEqual(await readLatestRelease(reply(undefined, 404), at), { failure: FEED_FAILURE.answered, checkedAt: at() });
assert.deepEqual(await readLatestRelease(async () => { throw new TypeError("fetch failed"); }, at), { failure: FEED_FAILURE.unreachable, checkedAt: at() });

const awake = setInterval(() => {}, 1_000);
try {
  const stalled: typeof fetch = async (_input, options) => new Promise((_resolve, reject) => {
    const signal = options!.signal!;
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  assert.deepEqual(await readLatestRelease(stalled, at, 200), { failure: FEED_FAILURE.unreachable, checkedAt: at() });
} finally { clearInterval(awake); }

const realFetch = globalThis.fetch;
globalThis.fetch = reply(tag);
try {
  let output = "";
  await runDesktopBridge({ version: "0.185.4", resolveTarget: () => { throw new Error("update-latest must not look for the background service"); },
    input: Readable.from([`${JSON.stringify({ op: "update-latest" })}\n`]),
    output: new Writable({ write(chunk, _encoding, done) { output += chunk.toString(); done(); } }),
  });
  const frame = JSON.parse(output);
  assert.equal(frame.ok, true, output);
  assert.equal(frame.result.version, "0.186.0");
  assert.equal(typeof frame.result.checkedAt, "number");
} finally { globalThis.fetch = realFetch; }

emitSentinel({ passed: counted.cells(), failed: 0 });
