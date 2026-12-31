import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { after, test } from "node:test";
import YAML from "yaml";
import { createServer } from "node:http";
import { emitSentinel } from "../bin/smoke/sentinel.mjs";
import { preflightNpmPublish, classifyDirectPublishPermission } from "./preflight-npm-publish.mjs";
import { closureFromConfig } from "./verify-publish-closure.mjs";
import { releaseManifests, stageReleasePlan, STAGING_TAG } from "./stage-release-plan.mjs";

import { checkServedManager } from "./check-served-manager.mjs";

const root = join(import.meta.dirname, "..");

test("only a changed Manager contract needs a served dashboard entry, before either publish mode", async () => {
  const { jobs } = YAML.parse(readFileSync(join(root, ".github/workflows/changesets.yml"), "utf8"));
  const record = jobs.pack.steps.find(step => step.name === "Record the release candidate");
  assert.match(record.run, /managerBrowserContractSource\(\)\.clusterDigest/);
  assert.match(record.run, /"manager":"%s"/);
  const check = jobs.release.steps.find(step => step.run?.includes("node scripts/check-served-manager.mjs"));
  assert.equal(check.if, "steps.find.outputs.pack != ''");
  assert.equal(jobs.publish.needs, "release");
  assert.equal(check["continue-on-error"], undefined);
  const early = jobs.pack.steps.find(step => step.id === "dashboard");
  assert.equal(early.run, check.run);
  assert.equal(early["continue-on-error"], true);
  assert.ok(jobs.pack.steps.indexOf(early) > jobs.pack.steps.indexOf(record));
  const warning = jobs.pack.steps.find(step => step.if === "steps.dashboard.outcome == 'failure'");
  assert.match(warning.run, /::warning::.*\$digest/);
  const before = `sha256:${"a".repeat(64)}`, next = `sha256:${"b".repeat(64)}`;
  const never = () => assert.fail("unchanged contracts must not contact Cloud");
  await checkServedManager(before, before, never);
  await assert.rejects(checkServedManager(undefined, undefined, never), /invalid Manager contract digest/);
  const module = "/assets/manager-contracts-a_B-1.js";
  const calls = [];
  const serve = (text, path = module) => async (url, options) => {
    calls.push(url);
    assert.equal(options.redirect, "error");
    return url.endsWith(".json") ? Response.json({ v: 1, module: path }) : new Response(text);
  };
  await checkServedManager(next, before, serve(`export const contracts={"${next}":{}}`));
  assert.deepEqual(calls, ["https://cotal.cloud/manager-contracts.json", `https://cotal.cloud${module}`]);
  await assert.rejects(checkServedManager(next, before, serve(`"${before}" "${next}0"`)), /lacks the new digest/);
  await assert.rejects(checkServedManager(next, before, serve(`"${next}"`, "//other.example/module.js")), /invalid Manager contract manifest/);
  await assert.rejects(checkServedManager(next, before, async () => new Response(null, { status: 503 })), /HTTP 503/);
});

test("publisher waits for its uploaded pack in both modes and refuses an unreadable artifact", () => {
  const workflow = YAML.parse(readFileSync(join(root, ".github/workflows/changesets.yml"), "utf8"));
  const { steps, permissions } = workflow.jobs.publish;
  const upload = steps.find((step) => step.id === "packed");
  const ready = steps.find((step) => step.name === "Wait for the packed artifact to be listed");
  const publish = steps.find((step) => step.id === "publish");
  assert(ready, "fresh upload must be listed before the publisher consumes it");
  assert(steps.indexOf(upload) < steps.indexOf(ready) && steps.indexOf(ready) < steps.indexOf(publish));
  assert.equal(ready.if, undefined, "both direct and staged publication need the guard");
  assert.equal(ready["timeout-minutes"], 2);
  assert.equal(permissions.actions, "read");
  assert.equal(ready.env.GH_TOKEN, "${{ github.token }}");
  assert.equal(ready.env.ARTIFACT_ID, "${{ steps.packed.outputs.artifact-id }}");
  assert.equal(publish.with["pack-dir-artifact-id"], ready.env.ARTIFACT_ID);

  const scratch = mkdtempSync(join(tmpdir(), "release-artifact-ready-"));
  try {
    const bin = join(scratch, "bin"), calls = join(scratch, "calls"), sleeps = join(scratch, "sleeps");
    mkdirSync(bin);
    writeFileSync(join(bin, "gh"), `#!${process.execPath}
const fs = require("node:fs"), { execFileSync } = require("node:child_process");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.CALLS, JSON.stringify(args) + "\\n");
const attempt = fs.readFileSync(process.env.CALLS, "utf8").trim().split("\\n").length;
if (process.env.CASE === "api-error") process.exit(42);
if (process.env.CASE === "malformed") { console.error("invalid API response"); process.exit(1); }
const artifact = { id: 13915728551, name: "changeset-pack", expired: false };
if (process.env.CASE === "expired") artifact.expired = true;
if (process.env.CASE === "wrong-name") artifact.name = "other-pack";
if (process.env.CASE === "wrong-id") artifact.id--;
const visible = process.env.CASE !== "absent" && (process.env.CASE !== "delayed" || attempt >= 3);
// Feed two pages through the workflow's actual jq filter, including unrelated artifacts.
const pages = JSON.stringify({ artifacts: [{ ...artifact, id: 1 }] }) + "\\n" + JSON.stringify({ artifacts: visible ? [artifact] : [] });
process.stdout.write(execFileSync("jq", ["-r", args[args.indexOf("--jq") + 1]], { input: pages }));
`, { mode: 0o755 });
    writeFileSync(join(bin, "sleep"), `#!${process.execPath}\nrequire("node:fs").appendFileSync(process.env.SLEEPS, process.argv.slice(2).join(" ") + "\\n");\n`, { mode: 0o755 });
    for (const [kind, expected, attempts] of [["immediate", 0, 1], ["delayed", 0, 3], ["absent", 1, 30], ["expired", 1, 30], ["wrong-name", 1, 30], ["wrong-id", 1, 30], ["api-error", 42, 1], ["malformed", 1, 1], ["invalid-id", 1, 0]]) {
      writeFileSync(calls, "");
      writeFileSync(sleeps, "");
      const env = { PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`, HOME: scratch, GH_CONFIG_DIR: scratch, GITHUB_REPOSITORY: "owner/repository", GITHUB_RUN_ID: "123", ARTIFACT_ID: kind === "invalid-id" ? "" : "13915728551", CASE: kind, CALLS: calls, SLEEPS: sleeps };
      // A subshell stands in for the step so exit 0 cannot skip the following publisher.
      const result = spawnSync("bash", ["-e", "-o", "pipefail", "-c", `(\n${ready.run}\n)\nprintf 'publisher reached\\n'`], { env, encoding: "utf8", timeout: 15_000 });
      assert.equal(result.status, expected, `${kind}: ${result.stderr}`);
      assert.equal(result.stdout.includes("publisher reached"), expected === 0, kind);
      const requests = readFileSync(calls, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
      assert.equal(requests.length, attempts, kind);
      for (const args of requests) assert.deepEqual(args.slice(0, 4), ["api", "--paginate", "repos/owner/repository/actions/runs/123/artifacts?per_page=100", "--jq"]);
      const waits = readFileSync(sleeps, "utf8").trim().split("\n").filter(Boolean);
      assert.equal(waits.length, Math.max(0, attempts - 1), kind);
      assert(waits.every((seconds) => seconds === "2"));
      if (["absent", "expired", "wrong-name", "wrong-id"].includes(kind)) assert.match(result.stderr, /not listed in run 123 after 30 attempts/);
    }
  } finally { rmSync(scratch, { recursive: true, force: true }); }
});

test("direct install verification stays outside publisher concurrency while staged verification stays inside", () => {
  const workflow = YAML.parse(readFileSync(join(root, ".github/workflows/changesets.yml"), "utf8"));
  const inside = workflow.jobs.publish.steps.find((step) => step.run?.includes("verify-release-installable.mjs"));
  const outside = workflow.jobs["verify-install"].steps.find((step) => step.run?.includes("verify-release-installable.mjs"));
  assert.equal(inside.if, "steps.publish.outputs.published == 'true' && needs.release.outputs.staged == 'true'", "direct installs must not hold the publish queue");
  assert(outside, "direct install verification must run in the following job");
  assert.equal(outside.if, "needs.publish.outputs.staged != 'true'");
  assert.equal(outside.run, inside.run, "both modes use the same existing closure and install scripts");
  assert.equal(workflow.jobs["verify-install"].concurrency, undefined);
  const steps = workflow.jobs["verify-install"].steps;
  assert(steps.indexOf(outside) < steps.findIndex((step) => step.name === "Cut the GitHub Release"));
});

test("one frozen select output governs artifact selection, verification and promotion despite later variable changes", () => {
  const text = readFileSync(join(root, ".github/workflows/changesets.yml"), "utf8");
  const workflow = YAML.parse(text);
  assert.equal((text.match(/vars\.COTAL_STAGED_RELEASE/g) ?? []).length, 1, "mutable repo variable must only be read once");
  const freeze = workflow.jobs.select.steps.find((step) => step.id === "release-mode");
  assert(freeze, "select snapshots the mode before staging the artifact");
  assert.equal(freeze.env.STAGED_RELEASE, "${{ vars.COTAL_STAGED_RELEASE == 'true' }}");
  assert.equal(workflow.jobs.select.outputs.staged, "${{ steps.release-mode.outputs.staged }}");
  const record = workflow.jobs.pack.steps.find((step) => step.name === "Record the release candidate");
  assert.equal(record.env.STAGED, "${{ needs.select.outputs.staged }}");
  assert(record.run.includes('"staged":"%s"') && record.run.includes('"$STAGED"'));
  const find = workflow.jobs.release.steps.find((step) => step.id === "find");
  assert(find.run.includes('"staged=\\(.staged)"'));
  assert.equal(workflow.jobs.release.outputs.staged, "${{ steps.find.outputs.staged }}");
  assert.equal(workflow.jobs.publish.needs, "release");
  assert.equal(workflow.jobs.publish.outputs.staged, "${{ needs.release.outputs.staged }}");
  const stagedSelect = workflow.jobs.pack.steps.filter((step) => step.if?.includes("needs.select.outputs.staged"));
  const stagedPublish = workflow.jobs.publish.steps.filter((step) => step.if?.includes("needs.release.outputs.staged"));
  const directVerify = workflow.jobs["verify-install"].steps.find((step) => step.run?.includes("verify-release-installable.mjs"));
  assert.equal(stagedSelect.length, 3);
  assert.equal(stagedPublish.length, 3);
  const runs = (condition, selected, later) => {
    const values = { "steps.select.outputs.mode": "publish", "github.event_name": "workflow_dispatch", "steps.publish.outputs.published": "true", "steps.release-mode.outputs.staged": selected, "needs.select.outputs.staged": selected, "needs.release.outputs.staged": selected, "needs.publish.outputs.staged": selected, "vars.COTAL_STAGED_RELEASE": later };
    const resolved = condition.replace(/\b(?:steps|needs|github|vars)\.[\w.-]+/g, (key) => {
      assert(Object.hasOwn(values, key), `unknown workflow input: ${key}`);
      return JSON.stringify(values[key]);
    });
    assert.match(resolved, /^[\s"'\w=!&-]+$/);
    return Function(`return (${resolved})`)();
  };
  for (const selected of ["false", "true"]) for (const later of ["false", "true"]) {
    for (const step of [...stagedSelect, ...stagedPublish]) assert.equal(runs(step.if, selected, later), selected === "true");
    assert.equal(runs(directVerify.if, selected, later), selected !== "true");
  }
  const scratch = mkdtempSync(join(tmpdir(), "release-mode-snapshot-"));
  try {
    for (const selected of ["false", "true"]) {
      const output = join(scratch, `output-${selected}`);
      const result = spawnSync("bash", ["-e", "-c", freeze.run], { env: { PATH: process.env.PATH, GITHUB_OUTPUT: output, STAGED_RELEASE: selected }, encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(readFileSync(output, "utf8"), `staged=${selected}\n`);
    }
  } finally { rmSync(scratch, { recursive: true, force: true }); }
});

test("unset, false and unrelated variables preserve the original plan and skip every staged step", () => {
  const workflow = YAML.parse(readFileSync(join(root, ".github/workflows/changesets.yml"), "utf8"));
  const pack = workflow.jobs.pack.steps.find((step) => step.id === "pack");
  assert.equal(pack.with["publish-plan-artifact-id"], "${{ steps.staged-plan.outputs.artifact-id || steps.plan.outputs.publish-plan-artifact-id }}");
  const optional = [
    ...workflow.jobs.pack.steps.filter((step) => step.with?.["artifact-ids"] || step.id === "staged-plan" || step.run?.includes("stage-release-plan.mjs stage")),
    ...workflow.jobs.publish.steps.filter((step) => step.run?.includes("stage-release-plan.mjs check") || step.run?.includes("npm dist-tag add")),
  ];
  assert.equal(optional.length, 5);
  for (const value of [undefined, "", "false", "enabled", "true"]) {
    const enabled = optional.filter((step) => {
      assert.match(step.if, /(?:^| && )needs\.(?:select|release)\.outputs\.staged == 'true'$/);
      return value === "true";
    });
    assert.equal(enabled.length, value === "true" ? 5 : 0);
    const planArtifact = (value === "true" ? "staged-artifact" : "") || "original-artifact";
    assert.equal(planArtifact, value === "true" ? "staged-artifact" : "original-artifact");
  }
  const publisher = workflow.jobs.publish.steps.find((step) => step.id === "publish");
  assert.equal(publisher.if, undefined, "standard upload must not require staging or settings-read access");
  assert(!workflow.jobs.publish.steps.some((step) => step.run?.includes("preflight-npm-publish.mjs")));
});

test("workflow parses and every ID download flattens the artifact into its declared plan path", () => {
  const workflow = YAML.parse(readFileSync(join(root, ".github/workflows/changesets.yml"), "utf8"));
  for (const name of ["pack", "publish"]) {
    const downloads = workflow.jobs[name].steps.filter((step) => step.with?.["artifact-ids"]);
    assert.equal(downloads.length, 1);
    assert.equal(downloads[0].with["merge-multiple"], true);
  }
  const steps = workflow.jobs.publish.steps;
  const verify = steps.findIndex((step) => step.name === "Verify published closure and registry installation");
  const promote = steps.findIndex((step) => step.name === "Promote verified packages to latest");
  assert(verify >= 0 && promote > verify);
  assert.match(steps[verify].run, /verify-release-installable\.mjs.*--closure/);
  assert.equal(steps[promote].if, "steps.publish.outputs.published == 'true' && needs.release.outputs.staged == 'true'");
  assert.equal(steps[promote]["continue-on-error"], undefined);
});
const entry = (name) => ({ kind: "publish", name, version: "1.2.3", access: "public", tag: "latest" });
const manifests = [{ name: "core", version: "1.2.3" }, { name: "adapter", version: "1.2.3", peerDependencies: { core: "*" } }, { name: "cotal-ai", version: "1.2.3", dependencies: { core: "*" } }];
const fixed = manifests.map((pkg) => pkg.name);
const plan = () => ({ version: 1, plan: [[entry("core")], [entry("adapter"), entry("cotal-ai")]] });

test("direct publishing needs no dist-tag grant and unreadable settings do not assert write authority", async () => {
  const claims = { repository: "Cotal-AI/Cotal", workflow_ref: "Cotal-AI/Cotal/.github/workflows/changesets.yml@refs/heads/main", ref: "refs/heads/main", event_name: "workflow_dispatch", environment: "npm-publish", aud: "npm:registry.npmjs.org", jti: "synthetic" };
  const publisher = { type: "github", claims: { repository: claims.repository, workflow_ref: { file: "changesets.yml" }, environment: "npm-publish" }, permissions: ["createPackage"] };
  assert.equal(classifyDirectPublishPermission([publisher]), "createPackage");
  assert.equal(classifyDirectPublishPermission([{ ...publisher, permissions: ["manageDistTags"] }]), "stage-only");
  let mode = "missing", writes = 0;
  const server = createServer((request, response) => {
    response.setHeader("Content-Type", "application/json");
    if (request.method !== "GET" && !request.url.includes("/oidc/token/exchange/")) writes++;
    if (request.url.startsWith("/id-token")) response.end(JSON.stringify({ value: `synthetic.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature` }));
    else if (request.url.includes("/oidc/token/exchange/")) { response.writeHead(201); response.end(JSON.stringify({ token: "synthetic-not-a-credential" })); }
    else if (request.url.endsWith("/trust")) {
      if (mode === "unreadable") { response.writeHead(401); response.end("{}"); }
      else response.end(JSON.stringify([{ ...publisher, permissions: mode === "ready" ? ["createPackage", "manageDistTags"] : ["createPackage"] }]));
    } else if (request.url.endsWith("/1.2.3")) { response.writeHead(404); response.end("{}"); }
    else response.end("{}");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const registryBase = `http://127.0.0.1:${server.address().port}`;
  const options = { fixedPackages: ["one"], workspacePackages: [{ name: "one", version: "1.2.3", path: "/synthetic" }], registryBase, env: { GITHUB_REPOSITORY: claims.repository, GITHUB_REF: claims.ref, GITHUB_EVENT_NAME: claims.event_name, ACTIONS_ID_TOKEN_REQUEST_URL: `${registryBase}/id-token`, ACTIONS_ID_TOKEN_REQUEST_TOKEN: "synthetic-not-a-credential" }, log: () => {} };
  try {
    for (mode of ["missing", "unreadable", "ready"]) {
      const result = await preflightNpmPublish(options);
      assert.equal(result.state, "ready");
      assert.equal(result.rows[0].direct, mode === "unreadable" ? "unverifiable:trust-endpoint-needs-npm-token" : "createPackage");
    }
    assert.equal(writes, 0);
  } finally { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
});

test("staging preserves supported plan fields and derives dependency order with binary last", () => {
  const source = plan();
  const result = stageReleasePlan(source, fixed, manifests);
  assert.deepEqual(result.specs, ["core@1.2.3", "adapter@1.2.3", "cotal-ai@1.2.3"]);
  assert(result.document.plan.flat().every((release) => release.tag === STAGING_TAG));
  assert(source.plan.flat().every((release) => release.tag === "latest"));
  for (const group of result.document.plan) for (const release of group) release.tarball = { path: `packages/${release.name}.tgz`, integrity: "sha256-synthetic" };
  assert.deepEqual(stageReleasePlan(result.document, fixed, manifests, { packed: true }).specs, result.specs);
});

test("incomplete, duplicate, foreign, mixed, latest-packed and disordered plans refuse", () => {
  const cases = [
    (p) => p.plan.pop(),
    (p) => p.plan[1].push(entry("core")),
    (p) => { p.plan[0][0].name = "foreign"; },
    (p) => { p.plan[0][0].version = "1.2.2"; },
    (p) => { p.plan[0][0].kind = "tag-only"; },
    (p) => { p.plan[0][0].tag = "beta"; },
    (p) => { p.plan.reverse(); },
    (p) => { p.version = 2; },
  ];
  for (const change of cases) { const candidate = plan(); change(candidate); assert.throws(() => stageReleasePlan(candidate, fixed, manifests)); }
  assert.throws(() => stageReleasePlan(plan(), fixed, manifests, { packed: true }), /tag/);
  assert.throws(() => stageReleasePlan(plan(), fixed, [...manifests, { name: "outside", version: "1.2.3" }]), /workspace/);
});

test("real repository closure produces complete dependency-ordered promotion specs", () => {
  const packages = releaseManifests(root);
  const names = closureFromConfig(readFileSync(join(root, ".changeset/config.json"), "utf8"));
  const remaining = new Set(names), groups = [];
  while (remaining.size) {
    const ready = packages.filter((pkg) => remaining.has(pkg.name) && Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies, ...pkg.peerDependencies }).every((dependency) => !remaining.has(dependency)));
    assert(ready.length > 0);
    groups.push(ready.map((pkg) => ({ ...entry(pkg.name), version: pkg.version })));
    for (const pkg of ready) remaining.delete(pkg.name);
  }
  const result = stageReleasePlan({ version: 1, plan: groups }, names, packages);
  assert.equal(result.specs.length, names.length);
  assert.equal(result.specs.at(-1), `cotal-ai@${packages.find((pkg) => pkg.name === "cotal-ai").version}`);
});

test("actual workflow promotion shell uses ordinary npm, stops on error and does not promote after failed verification", () => {
  const workflow = YAML.parse(readFileSync(join(root, ".github/workflows/changesets.yml"), "utf8"));
  const script = workflow.jobs.publish.steps.find((step) => step.name === "Promote verified packages to latest")?.run;
  assert(script, "ordinary promotion block must exist");
  const scratch = mkdtempSync(join(tmpdir(), "release-promotion-shell-"));
  try {
    mkdirSync(join(scratch, "bin"));
    writeFileSync(join(scratch, "package.json"), '{"type":"commonjs"}');
    const capture = join(scratch, "calls");
    writeFileSync(join(scratch, "promote-specs.txt"), "core@1.2.3\nadapter@1.2.3\ncotal-ai@1.2.3\n");
    writeFileSync(join(scratch, "bin/npm"), `#!${process.execPath}\nconst fs=require("node:fs"); fs.appendFileSync(${JSON.stringify(capture)},process.argv.slice(2).join(" ")+"\\n");if(process.env.REFUSE && process.argv.includes("adapter@1.2.3"))process.exit(1);\n`, { mode: 0o755 });
    const env = { PATH: `${scratch}/bin:${dirname(process.execPath)}:/usr/bin:/bin`, HOME: scratch, RUNNER_TEMP: scratch, DO_NOT_TRACK: "1" };
    const success = spawnSync("bash", ["-e", "-c", script], { env, encoding: "utf8" });
    assert.equal(success.status, 0, success.stderr);
    assert.equal(readFileSync(capture, "utf8"), "dist-tag add core@1.2.3 latest\ndist-tag add adapter@1.2.3 latest\ndist-tag add cotal-ai@1.2.3 latest\n");
    writeFileSync(capture, "");
    assert.equal(spawnSync("bash", ["-e", "-c", script], { env: { ...env, REFUSE: "1" } }).status, 1);
    assert(!readFileSync(capture, "utf8").includes("cotal-ai"));
    writeFileSync(capture, "");
    assert.equal(spawnSync("bash", ["-e", "-c", `false\n${script}`], { env }).status, 1);
    assert.equal(readFileSync(capture, "utf8"), "");
    writeFileSync(join(scratch, "bin/npm"), `#!${process.execPath}\nconst fs=require("node:fs");fs.appendFileSync(${JSON.stringify(capture)},process.argv.slice(2).join(" ")+"\\n");console.error("npm error code ETARGET");process.exit(1);\n`, { mode: 0o755 });
    const verifier = join(root, "scripts/verify-release-installable.mjs");
    const refused = spawnSync("bash", ["-e", "-c", `"${process.execPath}" "${verifier}" 1.2.3 --closure --deadline-ms=200 --poll-interval-ms=1\n${script}`], { env: { ...env, TMPDIR: scratch }, encoding: "utf8", timeout: 5_000 });
    assert.equal(refused.status, 1, refused.stderr + refused.stdout);
    assert.match(refused.stdout, /VERDICT: NOT INSTALLABLE/);
    const calls = readFileSync(capture, "utf8");
    assert.match(calls, /install --prefer-online/);
    assert(!calls.includes("dist-tag"), "actual verifier refusal must leave every latest tag untouched");
  } finally { rmSync(scratch, { recursive: true, force: true }); }
});

after(() => {
  emitSentinel({ passed: 10, failed: 0 });
});
