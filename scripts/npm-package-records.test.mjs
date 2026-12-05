import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { test } from "node:test";
import { assertPackageRecords, cutRefusal, publishableNamesAt } from "./npm-package-records.mjs";
import { repository, tree } from "./records-test-repository.mjs";

const answer = (status, body) => ({ status, json: async () => { if (body === undefined) throw new SyntaxError("not json"); return body; } });
const record = (name, versions = ["1.0.0"]) => answer(200, { name, "dist-tags": versions.includes("1.0.0") ? { latest: "1.0.0" } : {}, versions: Object.fromEntries(versions.map((version) => [version, {}])) });

function registry(answers) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    const name = decodeURIComponent(String(url).split("/").slice(3).join("/"));
    const next = answers[name];
    return typeof next === "function" ? next(calls.filter((call) => call.url === String(url)).length) : next ?? record(name);
  };
  return { fetchImpl, calls };
}

const options = (names, fake, extra = {}) => ({ names, registryBase: "https://registry.example", fetchImpl: fake.fetchImpl, retryDelayMs: 0, ...extra });
const names = ["cotal-ai", "@cotal-ai/core", "@cotal-ai/browser-use"];

test("every package with a version on the registry passes, read with GET and no credentials", async () => {
  const fake = registry({});
  await assertPackageRecords(options(names, fake));
  assert.equal(fake.calls.length, 3);
  assert(fake.calls.some((call) => call.url === "https://registry.example/%40cotal-ai%2Fbrowser-use"));
  for (const { init } of fake.calls) {
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "manual");
    assert.deepEqual(Object.keys(init.headers), ["Accept"]);
  }
});

test("a package with no record refuses with every missing name in one line and the two steps", async () => {
  const fake = registry({ "@cotal-ai/browser-use": answer(404, {}), "@cotal-ai/core": answer(404, {}) });
  const error = await assertPackageRecords(options(names, fake)).then(() => undefined, (thrown) => thrown);
  assert(error instanceof Error);
  assert.equal(cutRefusal(error), [
    "refused: no npm record for @cotal-ai/core, @cotal-ai/browser-use; nothing was merged",
    "1. A package owner publishes the first version once: npm publish --access=public",
    "2. The owner adds the trusted publisher to each package: repository Cotal-AI/Cotal, workflow changesets.yml, environment npm-publish. After both steps, run it again.",
    "The publish workflow cannot create a new package. See docs/release.md#adding-a-publishable-package",
  ].join("\n"));
  assert.equal(fake.calls.length, 3, "a 404 is an answer and is not retried");
});

test("a scoped package whose record holds no version is treated as missing", async () => {
  const fake = registry({ "@cotal-ai/browser-use": record("@cotal-ai/browser-use", []) });
  await assert.rejects(() => assertPackageRecords(options(names, fake)), /no npm record for @cotal-ai\/browser-use/);
});

test("a package that holds only prereleases and has no latest tag still has a record", async () => {
  const fake = registry({ "@cotal-ai/browser-use": record("@cotal-ai/browser-use", ["0.1.0-next.1", "0.1.0-next.2"]) });
  await assertPackageRecords(options(names, fake));
});

test("one 5xx is retried and a later answer decides", async () => {
  const fake = registry({ "@cotal-ai/core": (call) => call === 1 ? answer(503, {}) : record("@cotal-ai/core") });
  await assertPackageRecords(options(names, fake));
  assert.equal(fake.calls.filter((call) => call.url.endsWith("%40cotal-ai%2Fcore")).length, 2);
});

test("a registry that keeps answering 5xx is refused as unreadable, never as missing", async () => {
  const fake = registry({ "@cotal-ai/core": answer(503, {}), "@cotal-ai/browser-use": answer(404, {}) });
  const unreadableOnly = await assertPackageRecords(options(["cotal-ai", "@cotal-ai/core"], fake)).then(() => undefined, (thrown) => thrown);
  assert.equal(cutRefusal(unreadableOnly), [
    "refused: npm record for @cotal-ai/core (HTTP 503) could not be read; nothing was merged",
    "The registry did not answer, so nothing is assumed about them. Run it again when it answers.",
  ].join("\n"));
  const mixed = await assertPackageRecords(options(names, fake)).then(() => undefined, (thrown) => thrown);
  assert.match(mixed.message, /^no npm record for @cotal-ai\/browser-use\n/);
});

test("429, a redirect, a transport error and a body for another package are all unreadable", async () => {
  const cases = {
    429: answer(429, {}),
    302: answer(302, {}),
    "not json": answer(200, undefined),
    "another package": answer(200, { name: "someone-else", versions: { "1.0.0": {} } }),
  };
  for (const [label, response] of Object.entries(cases)) {
    const fake = registry({ "@cotal-ai/core": response });
    await assert.rejects(() => assertPackageRecords(options(["@cotal-ai/core"], fake)), /could not be read/, label);
  }
  const offline = { fetchImpl: async () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } }); } };
  await assert.rejects(() => assertPackageRecords(options(["@cotal-ai/core"], offline)), /@cotal-ai\/core \(ENOTFOUND\) could not be read/);
});

test("a registry that never answers is refused as unreadable once the total deadline passes", async () => {
  const hung = { fetchImpl: () => new Promise(() => {}) };
  const started = Date.now();
  await assert.rejects(() => assertPackageRecords(options(names, hung, { deadline: Date.now() + 250 })), /no answer in time[\s\S]*could not be read/);
  assert(Date.now() - started < 2_000);
});

test("a release with no public package is refused instead of passing with nothing read", async () => {
  await assert.rejects(() => assertPackageRecords(options([], registry({}))), /no public package/);
});

test("the publishable set is the public part of the fixed group and does not depend on any version", () => {
  const first = tree(["cotal-ai", "@cotal-ai/core", "@cotal-ai/tui"], {
    bin: { name: "cotal-ai", version: "0.196.0" },
    "packages/core": { name: "@cotal-ai/core", version: "0.196.0" },
    "implementations/tui": { name: "@cotal-ai/tui", version: "0.196.0", private: true },
    "implementations/web": { name: "@cotal-ai/web", version: "0.196.0" },
    "packages/smoke-kit": { name: "@cotal-ai/smoke-kit", version: "0.196.0", private: true },
  });
  const { dir, git, shas } = repository([first, { ...first, "packages/core/package.json": { name: "@cotal-ai/core", version: "0.197.0" } }]);
  try {
    assert.deepEqual(publishableNamesAt(shas[0], git), ["@cotal-ai/core", "cotal-ai"]);
    assert.deepEqual(publishableNamesAt(shas[1], git), publishableNamesAt(shas[0], git));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a fixed name with no workspace package is an error and not a silent gap", () => {
  const { dir, git, shas } = repository([tree(["cotal-ai", "@cotal-ai/ghost"], { bin: { name: "cotal-ai", version: "1.0.0" } })]);
  try {
    assert.throws(() => publishableNamesAt(shas[0], git), /@cotal-ai\/ghost/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("release:cut reads the records before it can wait for or merge the version PR", () => {
  const source = readFileSync(new URL("./release-cut.mjs", import.meta.url), "utf8");
  const read = source.indexOf("await assertPackageRecords(");
  assert(read > 0);
  assert(read < source.indexOf("for (;;)"), "the read must come before the wait for the pack");
  assert(read < source.indexOf('"pr", "merge"'), "the read must come before the merge");
  assert(read > source.indexOf("carries no changeset"));
  assert.match(source.slice(read, read + 200), /publishableNamesAt\(sha\)/);
  assert.match(source.slice(read, read + 300), /fail\(cutRefusal\(error\)\)/);
});
