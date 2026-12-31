import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
const { parse } = createRequire(import.meta.url)("yaml");

// These tests run the step's own script under bash against a stand-in gh, which applies the script's own jq filters.
const skip = process.platform === "linux" ? false : "the rerun job runs on Linux";
const workflow = parse(readFileSync(new URL("../../.github/workflows/desktop-release-rerun.yml", import.meta.url), "utf8"));
const desktop = parse(readFileSync(new URL("../../.github/workflows/desktop.yml", import.meta.url), "utf8"));
const step = workflow.jobs.rerun.steps[0] as { run: string };

type Job = { name: string; conclusion: string; steps: { name: string; conclusion?: string }[]; runner_name: string; labels: string[] };
const job = (name: string, conclusion = "success", label = "ubuntu-24.04"): Job =>
  ({ name, conclusion, steps: [{ name: "Set up job" }], runner_name: "GitHub Actions 1", labels: [label] });
const arm = "native-build (macos-15, app,dmg)";
const intel = "native-build (macos-15-intel, app,dmg)";
const unserved = (name: string, label = "macos-15"): Job => ({ name, conclusion: "cancelled", steps: [], runner_name: "", labels: [label] });
const checkout = "Run actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803";
/** A Mac job that got a machine, whose given steps failed. The steps after the first failure are skipped. */
const failedAt = (name: string, label: string, ...failed: string[]): Job => ({ ...job(name, "failure", label),
  steps: ["Set up job", checkout, "Run pnpm --dir desktop test"].map((step, i, all) => ({ name: step,
    conclusion: failed.includes(step) ? "failure" : all.slice(0, i).some(earlier => failed.includes(earlier)) ? "skipped" : "success" })) });
// The record of a tag's run whose Apple Silicon build got no machine, by job name and conclusion.
const missed = [unserved(arm), job(intel, "success", "macos-15-intel"), job("native-build (windows-2022, nsis,msi)", "success", "windows-2022"),
  job("mac-proofs (macos-15)", "success", "macos-15"), job("linux-stage"), job("mac-stage", "skipped"), job("promote-release", "skipped"), job("release", "failure")];
const having = (...changed: Job[]) => missed.map(row => changed.find(other => other.name === row.name) ?? row);

const stub = `#!/usr/bin/env node
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const root = process.env.STUB_ROOT, args = process.argv.slice(2);
const scenario = JSON.parse(fs.readFileSync(root + '/scenario.json', 'utf8'));
if (args[0] === 'run') { fs.appendFileSync(root + '/reruns', args.join(' ') + '\\n'); process.exit(0); }
const doc = args[1] === 'repos/owner/repo/actions/runs/7' ? { run_attempt: scenario.attempt }
  : args[1] === 'repos/owner/repo/actions/runs/7/attempts/2/jobs?per_page=100' ? { jobs: scenario.jobs } : undefined;
if (args[0] !== 'api' || !doc) { process.stderr.write('unexpected call: ' + args.join(' ') + '\\n'); process.exit(1); }
const result = spawnSync('jq', ['-r', args[args.indexOf('-q') + 1]], { input: JSON.stringify(doc), encoding: 'utf8' });
process.stdout.write(result.stdout); process.stderr.write(result.stderr); process.exit(result.status);
`;

function run(jobs: Job[], attempt = 2) {
  const root = mkdtempSync(join(tmpdir(), "desktop-rerun-"));
  try {
    mkdirSync(join(root, "bin"));
    writeFileSync(join(root, "bin", "gh"), stub);
    chmodSync(join(root, "bin", "gh"), 0o755);
    writeFileSync(join(root, "scenario.json"), JSON.stringify({ jobs, attempt }));
    const result = spawnSync("bash", ["--noprofile", "--norc", "-c", step.run], {
      cwd: root, encoding: "utf8", timeout: 30_000,
      env: { PATH: `${join(root, "bin")}:${dirname(process.execPath)}:/usr/bin:/bin`, HOME: root, STUB_ROOT: root, GH_TOKEN: "token-for-the-stand-in", GH_REPO: "owner/repo", RUN_ID: "7", RUN_ATTEMPT: "2" },
    });
    return { status: result.status, out: `${result.stdout}${result.stderr}`,
      reruns: existsSync(join(root, "reruns")) ? readFileSync(join(root, "reruns"), "utf8").split("\n").filter(Boolean) : [] };
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test("a run whose only problem is a Mac job without a machine is started again once", { skip }, () => {
  for (const jobs of [missed, having(unserved(intel, "macos-15-intel")), having(job(arm, "success", "macos-15"), unserved("mac-proofs (macos-15)"))]) {
    const result = run(jobs);
    assert.deepEqual([result.status, result.reruns], [0, ["run rerun 7 --failed"]], result.out);
  }
});

test("a Mac job whose machine couldn't fetch the code is started again", { skip }, () => {
  for (const step of [checkout, "Set up job"]) {
    const result = run(having(job(arm, "success", "macos-15"), failedAt("mac-proofs (macos-15)", "macos-15", step)));
    assert.deepEqual([result.status, result.reruns], [0, ["run rerun 7 --failed"]], result.out);
    assert.match(result.out, /no working Mac machine for: mac-proofs \(macos-15\)\./);
  }
});

test("nothing is started again when a job failed for another reason, or when every Mac job got a machine", { skip }, () => {
  const cases: [Job[], RegExp][] = [
    [having(job(arm, "failure", "macos-15")), /Every Mac job got a working machine/],
    [having(job(arm, "cancelled", "macos-15")), /Every Mac job got a working machine/],
    [having(job(arm, "success", "macos-15")), /Every Mac job got a working machine/],
    [having(failedAt(arm, "macos-15", "Run pnpm --dir desktop test")), /Every Mac job got a working machine/],
    [having(failedAt(arm, "macos-15", checkout), failedAt(intel, "macos-15-intel", "Run pnpm --dir desktop test")), /other jobs failed too, so nothing is rerun: native-build \(macos-15-intel/],
    [having(job(arm, "success", "macos-15"), failedAt("linux-stage", "ubuntu-24.04", checkout)), /Every Mac job got a working machine/],
    [having(job("linux-stage", "failure")), /other jobs failed too, so nothing is rerun: linux-stage/],
    [having(job(intel, "failure", "macos-15-intel")), /other jobs failed too, so nothing is rerun: native-build \(macos-15-intel/],
    [having(unserved("linux-stage", "ubuntu-24.04")), /other jobs failed too, so nothing is rerun: linux-stage/],
  ];
  for (const [jobs, said] of cases) {
    const result = run(jobs);
    assert.deepEqual([result.status, result.reruns], [0, []], result.out);
    assert.match(result.out, said);
  }
});

test("a run that someone already started again is left alone", { skip }, () => {
  const result = run(missed, 3);
  assert.deepEqual([result.status, result.reruns], [0, []], result.out);
  assert.match(result.out, /already started again/);
});

test("the job watches the desktop workflow's failed version tag runs, and may only start runs", () => {
  assert.deepEqual(workflow.on, { workflow_run: { workflows: [desktop.name], types: ["completed"] } });
  assert.deepEqual(desktop.on.push, { tags: ["v*"] });
  assert.deepEqual([workflow.permissions, workflow.jobs.rerun.permissions], [{}, { actions: "write" }]);
  for (const condition of ["workflow_run.event == 'push'", "startsWith(github.event.workflow_run.head_branch, 'v')", "workflow_run.conclusion == 'failure'", "workflow_run.run_attempt < 10"])
    assert.ok(workflow.jobs.rerun.if.includes(condition), condition);
});
