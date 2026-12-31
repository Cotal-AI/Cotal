import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { after, test } from "node:test";
import { emitSentinel } from "../bin/smoke/sentinel.mjs";

const root = join(import.meta.dirname, "..");
const cli = join(root, "node_modules/@changesets/cli/bin.js");

for (const tag of ["latest", "cotal-staged"]) test(`unmodified installed Changesets packs ${tag} schema and carries its tag to the publish boundary`, () => {
  const scratch = mkdtempSync(join(tmpdir(), "changesets-staged-contract-"));
  try {
    writeFileSync(join(scratch, "package.json"), JSON.stringify({ name: "synthetic-root", private: true, packageManager: "pnpm@11.28.2", type: "commonjs" }));
    writeFileSync(join(scratch, "pnpm-workspace.yaml"), 'packages:\n  - packages/*\n');
    mkdirSync(join(scratch, ".changeset"));
    writeFileSync(join(scratch, ".changeset/config.json"), JSON.stringify({ fixed: [["synthetic-staging-contract"]], access: "public", baseBranch: "main" }));
    const pkg = join(scratch, "packages/one"); mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "synthetic-staging-contract", version: "1.2.3", files: ["index.js"] }));
    writeFileSync(join(pkg, "index.js"), "module.exports = 1;\n");
    const input = join(scratch, "publish-plan.json"), packed = join(scratch, "packed");
    writeFileSync(input, JSON.stringify({ version: 1, plan: [[{ kind: "publish", name: "synthetic-staging-contract", version: "1.2.3", access: "public", tag }]] }));
    const env = { PATH: process.env.PATH, HOME: scratch, TMPDIR: scratch, DO_NOT_TRACK: "1", npm_config_provenance: "false" };
    const pack = spawnSync(process.execPath, [cli, "pack", "--from-publish-plan", input, "--out-dir", packed], { cwd: scratch, env, encoding: "utf8", timeout: 15_000 });
    assert.equal(pack.status, 0, pack.stderr + pack.stdout);
    const document = JSON.parse(readFileSync(join(packed, "publish-plan.json"), "utf8"));
    assert.equal(document.plan[0][0].tag, tag);
    assert.match(document.plan[0][0].tarball.integrity, /^sha256-/);
    const bin = join(scratch, "intercept"); mkdirSync(bin);
    const capture = join(scratch, "publish-args.json");
    // The standard Changesets process is unchanged. Only the write boundary is intercepted and
    // deliberately refused. Nothing reaches npm or receives a real credential.
    writeFileSync(join(bin, "pnpm"), `#!${process.execPath}\nconst fs=require("node:fs");const args=process.argv.slice(2);if(args[0]==="--version"){console.log("11.28.2");process.exit(0)}fs.writeFileSync(${JSON.stringify(capture)},JSON.stringify(args));console.log(JSON.stringify({error:{code:"ERR_PNPM_FETCH_403",message:"synthetic write boundary refused"}}));process.exit(1);\n`, { mode: 0o755 });
    const publish = spawnSync(process.execPath, [cli, "publish", "--from-pack-dir", packed, "--no-git-tag"], { cwd: scratch, env: { ...env, PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin` }, encoding: "utf8", timeout: 10_000 });
    assert.equal(publish.status, 1, publish.stderr + publish.stdout);
    const args = JSON.parse(readFileSync(capture, "utf8"));
    assert.equal(args[0], "publish");
    assert.equal(args[args.indexOf("--tag") + 1], tag);
    assert(args.some((arg) => arg.endsWith(".tgz")));
    assert.match(publish.stdout + publish.stderr, /synthetic write boundary refused/);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
});

const FIRST = "synthetic-retry-a", SECOND = "synthetic-retry-b";

// Stands in for pnpm at the write boundary. Each package has a list of outcomes, one per call, and the
// last one repeats. Every call is recorded with its argv, directory and the integrity of its tarball.
const fakePnpm = (execPath) => `#!${execPath}
const fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto");
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("11.28.2"); process.exit(0); }
const tarball = path.resolve(process.cwd(), args[1]);
const name = path.basename(tarball).slice(0, -"-1.2.3.tgz".length);
const sha = "sha256-" + crypto.createHash("sha256").update(fs.readFileSync(tarball)).digest("base64");
const earlier = fs.existsSync(process.env.CALLS) ? fs.readFileSync(process.env.CALLS, "utf8").split("\\n").filter(Boolean).map((line) => JSON.parse(line)).filter((call) => call.name === name).length : 0;
fs.appendFileSync(process.env.CALLS, JSON.stringify({ name, args, cwd: process.cwd(), sha }) + "\\n");
const outcomes = JSON.parse(process.env.OUTCOMES)[name];
const outcome = outcomes[Math.min(earlier, outcomes.length - 1)];
if (outcome === "ok") process.exit(0);
if (outcome === "nojson") { console.error("synthetic failure without a structured error"); process.exit(1); }
const error = outcome === "tlog"
  ? { code: "TLOG_CREATE_ENTRY_ERROR", message: "error creating tlog entry - (409) an equivalent entry already exists in the transparency log with UUID synthetic" }
  : { code: "ERR_PNPM_FETCH_403", message: "synthetic registry refusal of the package" };
console.log(JSON.stringify({ error }));
process.exit(1);
`;

// Records each 20 second timer and runs it at once, so a test sees the wait without sitting through it.
const SKIP_RETRY_WAIT = `import { appendFileSync } from "node:fs";
const real = globalThis.setTimeout;
globalThis.setTimeout = (callback, delay, ...rest) => {
  if (delay === 20000) { appendFileSync(process.env.DELAYS, delay + "\\n"); delay = 0; }
  return real(callback, delay, ...rest);
};
`;

// Packs two synthetic packages in two chunks with the real pack command, then publishes that pack with the real CLI.
function publishTwoChunks(outcomes) {
  const scratch = mkdtempSync(join(tmpdir(), "changesets-publish-retry-"));
  try {
    writeFileSync(join(scratch, "package.json"), JSON.stringify({ name: "synthetic-root", private: true, packageManager: "pnpm@11.28.2", type: "commonjs" }));
    writeFileSync(join(scratch, "pnpm-workspace.yaml"), 'packages:\n  - packages/*\n');
    mkdirSync(join(scratch, ".changeset"));
    writeFileSync(join(scratch, ".changeset/config.json"), JSON.stringify({ fixed: [[FIRST, SECOND]], access: "public", baseBranch: "main" }));
    for (const name of [FIRST, SECOND]) {
      const pkg = join(scratch, "packages", name); mkdirSync(pkg, { recursive: true });
      writeFileSync(join(pkg, "package.json"), JSON.stringify({ name, version: "1.2.3", files: ["index.js"] }));
      writeFileSync(join(pkg, "index.js"), "module.exports = 1;\n");
    }
    const release = (name) => ({ kind: "publish", name, version: "1.2.3", access: "public", tag: "latest" });
    const input = join(scratch, "publish-plan.json"), packed = join(scratch, "packed");
    writeFileSync(input, JSON.stringify({ version: 1, plan: [[release(FIRST)], [release(SECOND)]] }));
    const env = { PATH: process.env.PATH, HOME: scratch, TMPDIR: scratch, DO_NOT_TRACK: "1", npm_config_provenance: "false" };
    const pack = spawnSync(process.execPath, [cli, "pack", "--from-publish-plan", input, "--out-dir", packed], { cwd: scratch, env, encoding: "utf8", timeout: 20_000 });
    assert.equal(pack.status, 0, pack.stderr + pack.stdout);
    const document = JSON.parse(readFileSync(join(packed, "publish-plan.json"), "utf8"));
    const bin = join(scratch, "intercept"); mkdirSync(bin);
    writeFileSync(join(bin, "pnpm"), fakePnpm(process.execPath), { mode: 0o755 });
    const preload = join(scratch, "skip-retry-wait.mjs"), calls = join(scratch, "calls"), delays = join(scratch, "delays");
    writeFileSync(preload, SKIP_RETRY_WAIT);
    const publish = spawnSync(process.execPath, [cli, "publish", "--from-pack-dir", packed, "--no-git-tag"], {
      cwd: scratch,
      env: { ...env, PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`, NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`, CALLS: calls, DELAYS: delays, OUTCOMES: JSON.stringify(outcomes) },
      encoding: "utf8",
      timeout: 20_000,
    });
    const read = (file) => existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
    return { publish, document, calls: read(calls).map((line) => JSON.parse(line)), waits: read(delays).map(Number) };
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

test("a package whose transparency log entry was not created is published again from the same pack and the next chunk goes on", () => {
  const { publish, document, calls, waits } = publishTwoChunks({ [FIRST]: ["tlog", "ok"], [SECOND]: ["ok"] });
  assert.equal(publish.status, 0, publish.stderr + publish.stdout);
  assert.deepEqual(calls.map((call) => call.name), [FIRST, FIRST, SECOND]);
  assert.deepEqual(calls[1].args, calls[0].args);
  assert.equal(calls[1].cwd, calls[0].cwd);
  assert.equal(calls[0].sha, document.plan[0][0].tarball.integrity);
  assert.equal(calls[1].sha, calls[0].sha);
  assert.deepEqual(waits, [20_000]);
});

test("a registry refusal of the package is not retried and stops the next chunk", () => {
  const { publish, calls, waits } = publishTwoChunks({ [FIRST]: ["refuse"], [SECOND]: ["ok"] });
  assert.equal(publish.status, 1, publish.stderr + publish.stdout);
  assert.deepEqual(calls.map((call) => call.name), [FIRST]);
  assert.deepEqual(waits, []);
  assert.match(publish.stdout + publish.stderr, /ERR_PNPM_FETCH_403/);
});

test("a package that keeps failing to create its transparency log entry is tried three times, then the job fails", () => {
  const { publish, calls, waits } = publishTwoChunks({ [FIRST]: ["tlog"], [SECOND]: ["ok"] });
  assert.equal(publish.status, 1, publish.stderr + publish.stdout);
  assert.deepEqual(calls.map((call) => call.name), [FIRST, FIRST, FIRST]);
  assert.deepEqual(waits, [20_000, 20_000]);
  assert.match(publish.stdout + publish.stderr, /TLOG_CREATE_ENTRY_ERROR/);
});

test("a failure with no structured error is not retried", () => {
  const { publish, calls, waits } = publishTwoChunks({ [FIRST]: ["nojson"], [SECOND]: ["ok"] });
  assert.equal(publish.status, 1, publish.stderr + publish.stdout);
  assert.deepEqual(calls.map((call) => call.name), [FIRST]);
  assert.deepEqual(waits, []);
});

after(() => {
  emitSentinel({ passed: 16, failed: 0 });
});
