import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { missingRecordsRefusal, npmRecordCensus } from "./npm-package-records.mjs";

async function registry(statusFor) {
  const seen = [];
  const server = createServer((req, res) => {
    seen.push(req.url);
    res.writeHead(statusFor(decodeURIComponent(req.url.slice(1))), { "content-type": "application/json" });
    res.end("{}");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, seen, close: () => new Promise((r) => server.close(r)) };
}

test("a package npm has never seen is named, and every package is read", async () => {
  const names = ["cotal-ai", "@cotal-ai/core", "@cotal-ai/browser-use"];
  const npm = await registry((name) => (name === "@cotal-ai/browser-use" ? 404 : 200));
  try {
    const census = await npmRecordCensus(names, { registry: npm.url });
    assert.deepEqual(census.missing, ["@cotal-ai/browser-use"]);
    assert.deepEqual(census.present, ["cotal-ai", "@cotal-ai/core"]);
    assert.equal(npm.seen.length, 3);
    assert(npm.seen.includes("/@cotal-ai%2fcore"), "a scoped name is read as one path segment");
  } finally {
    await npm.close();
  }
  assert.match(missingRecordsRefusal(["@cotal-ai/browser-use"]), /no record for @cotal-ai\/browser-use.*changesets\.yml.*npm-publish\); nothing was merged/);
});

test("an answer other than present or absent refuses", async () => {
  const npm = await registry((name) => (name === "@cotal-ai/core" ? 503 : 200));
  try {
    await assert.rejects(npmRecordCensus(["cotal-ai", "@cotal-ai/core"], { registry: npm.url }), /answered 503 for @cotal-ai\/core/);
  } finally {
    await npm.close();
  }
  const unreachable = () => Promise.reject(new Error("connect ECONNREFUSED"));
  await assert.rejects(npmRecordCensus(["cotal-ai"], { fetchImpl: unreachable }), /record for cotal-ai could not be read/);
});
