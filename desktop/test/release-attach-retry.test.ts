import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
const { parse } = createRequire(import.meta.url)("yaml");

// The release job polls the run every 30 seconds until every build has ended, and attaches each platform's installers as
// they are staged. These tests run the step's own script under bash against a stand-in gh and curl, so a failed read, a
// failed download and a failed upload are the real ones the script meets. The stand-in applies the script's own jq filters.
// The release job runs on Linux, and its script uses mapfile. The bash that macOS ships is 3.2 and has no mapfile, and
// Windows has no bash to rely on, so these tests run where the step runs.
const skip = process.platform === "linux" ? false : "the release job runs on Linux, and its script needs that bash";
const ARTIFACTS = ["desktop-release-Linux-X64", "desktop-release-Windows-X64", "desktop-release-macOS-X64", "desktop-release-macOS-ARM64"];
// Consecutive passes that may each have a failed read before the job gives up: ten minutes at one pass per 30 seconds.
const BOUND = 20;
const UPLOAD_TRIES = 3;

const workflow = parse(readFileSync(new URL("../../.github/workflows/desktop.yml", import.meta.url), "utf8"));
const steps = workflow.jobs.release.steps as { name?: string; run?: string }[];
const attach = steps.find(step => step.name === "Attach each platform's installers as soon as they are staged");

type State = { jobs: string[][]; artifacts: string[] };
// The state moves on after `perState` sleeps (one by default), so a scenario can hold one picture for many passes.
// uploadErrors gives what gh prints, by platform, when its upload fails. It prints the status line of the HTTP error that
// ended the upload, `HTTP <status>: <message> (<url>)`, and the exit code is 1 whatever the status.
type Scenario = { states: State[]; perState?: number; failures?: Record<string, "always" | number[]>; uploadErrors?: Record<string, string> };

const stub = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const root = process.env.STUB_ROOT;
const me = path.basename(process.argv[1]);
const args = process.argv.slice(2);
const ARTIFACTS = ${JSON.stringify(ARTIFACTS)};
const scenario = JSON.parse(fs.readFileSync(root + '/scenario.json', 'utf8'));
const lines = file => fs.existsSync(root + '/' + file) ? fs.readFileSync(root + '/' + file, 'utf8').split('\\n').filter(Boolean) : [];
const state = scenario.states[Math.min(Math.floor(lines('sleeps').length / (scenario.perState || 1)), scenario.states.length - 1)];
const nth = key => {
  const file = root + '/n-' + Buffer.from(key).toString('hex');
  const n = (fs.existsSync(file) ? Number(fs.readFileSync(file, 'utf8')) : 0) + 1;
  fs.writeFileSync(file, String(n));
  return n;
};
const fails = key => {
  const n = nth(key);
  const rule = (scenario.failures || {})[key];
  return rule === 'always' || (Array.isArray(rule) && rule.includes(n));
};
const refuse = text => { process.stderr.write(text + '\\n'); process.exit(1); };
if (me === 'curl') {
  const id = Number(args[args.length - 1].split('/artifacts/')[1].split('/')[0]);
  const name = ARTIFACTS[id - 100];
  if (fails('download:' + name)) refuse('curl: (22) The requested URL returned error: 502');
  fs.writeFileSync(args[args.indexOf('-o') + 1], 'zip');
  process.exit(0);
}
if (args[0] === 'release' && (args[1] === 'view' || args[1] === 'create')) process.exit(0);
if (args[0] === 'release' && args[1] === 'upload') {
  const rest = args.slice(3);
  const name = path.basename(rest.filter(arg => !arg.startsWith('--'))[0]).replace('.pkg', '');
  const failed = fails('upload:' + name);
  fs.appendFileSync(root + '/uploads', (failed ? 'fail ' : 'ok ') + (rest.includes('--clobber') ? 'clobber ' : 'plain ') + name + '\\n');
  if (failed) refuse((scenario.uploadErrors || {})[name] || 'HTTP 502: 502 Bad Gateway (https://uploads.github.com/repos/owner/repo/releases/1/assets?name=' + name + ')');
  process.exit(0);
}
const filter = args[args.indexOf('-q') + 1];
const jq = doc => {
  const result = spawnSync('jq', ['-r', filter], { input: JSON.stringify(doc), encoding: 'utf8' });
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exit(result.status);
};
if (args[0] === 'api' && args[1].endsWith('/jobs')) {
  const key = filter.includes('mac-') ? 'jobs-mac' : filter.includes('native-build') ? 'jobs-native' : 'jobs-linux';
  if (fails(key)) refuse('gh: Server Error (HTTP 502)');
  jq({ jobs: state.jobs.map(([name, status, conclusion]) => ({ name, status, conclusion: conclusion === undefined ? null : conclusion })) });
}
if (args[0] === 'api' && args[1].includes('/artifacts?name=')) {
  const name = args[1].split('name=')[1];
  if (fails('artifacts:' + name)) refuse('gh: Server Error (HTTP 502)');
  jq({ artifacts: state.artifacts.includes(name) ? [{ id: 100 + ARTIFACTS.indexOf(name), expired: false, created_at: '2026-01-01T00:00:00Z' }] : [] });
}
refuse('unexpected call: ' + args.join(' '));
`;

function run(scenario: Scenario) {
  assert.ok(attach?.run, "the attach step is in the release job");
  const root = mkdtempSync(join(tmpdir(), "desktop-attach-"));
  try {
    const bin = join(root, "bin");
    mkdirSync(bin);
    const put = (name: string, text: string) => { writeFileSync(join(bin, name), text); chmodSync(join(bin, name), 0o755); };
    put("gh", stub);
    put("curl", stub);
    put("sleep", '#!/usr/bin/env bash\necho "$*" >> "$STUB_ROOT/sleeps"\nif [ "$(wc -l < "$STUB_ROOT/sleeps")" -gt 200 ]; then echo "the loop never ended" >&2; exit 99; fi\n');
    put("unzip", '#!/usr/bin/env bash\nzip=$2; dir=$4; name=$(basename "$zip" .zip); mkdir -p "$dir"; printf pkg > "$dir/$name.pkg"\n');
    writeFileSync(join(root, "scenario.json"), JSON.stringify(scenario));
    const result = spawnSync("bash", ["--noprofile", "--norc", "-c", attach.run], {
      cwd: root, encoding: "utf8", timeout: 120_000,
      env: { PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`, HOME: root, STUB_ROOT: root, GH_TOKEN: "token-for-the-stand-in", GH_REPO: "owner/repo", TAG: "v1.2.3", RUN_ID: "7", RUN_ATTEMPT: "1" },
    });
    const lines = (file: string) => existsSync(join(root, file)) ? readFileSync(join(root, file), "utf8").split("\n").filter(Boolean) : [];
    return { status: result.status, out: `${result.stdout}${result.stderr}`, sleeps: lines("sleeps").length, uploads: lines("uploads") };
  } finally { rmSync(root, { recursive: true, force: true }); }
}

const done = "completed";
const nativeDone = [["native-build (macos-15, app,dmg)", done, "success"], ["native-build (macos-15-intel, app,dmg)", done, "success"], ["native-build (windows-2022, nsis,msi)", done, "success"]];
const macDone = [["mac-proofs (macos-15)", done, "success"], ["mac-proofs (macos-15-intel)", done, "success"], ["mac-stage (ARM64)", done, "success"], ["mac-stage (X64)", done, "success"]];
const nativeRunning = [...nativeDone.slice(0, 2), ["native-build (windows-2022, nsis,msi)", "in_progress"]];
const linuxDone = [["linux-package", done, "success"], ["linux-stage", done, "success"]];
const ended: State = { jobs: [...nativeDone, ...macDone, ...linuxDone], artifacts: ARTIFACTS };
const without = (name: string) => ARTIFACTS.filter(artifact => artifact !== name);
const attached = (uploads: string[]) => uploads.filter(line => line.startsWith("ok ")).map(line => line.split(" ")[2]).sort();
const everything = [...ARTIFACTS].sort();
const windowsMissing: State = { jobs: [...nativeDone, ...macDone, ...linuxDone], artifacts: without("desktop-release-Windows-X64") };
const windowsRunning: State = { jobs: [...nativeRunning, ...linuxDone], artifacts: without("desktop-release-Windows-X64") };

test("a clean run attaches every platform and leaves, as before", { skip }, () => {
  const clean = run({ states: [ended] });
  assert.equal(clean.status, 0, clean.out);
  assert.match(clean.out, /All 4 platforms attached\./);
  assert.deepEqual(attached(clean.uploads), everything);
  assert.equal(clean.sleeps, 0);
  const waiting = run({ states: [{ jobs: [...nativeRunning, ...linuxDone], artifacts: without("desktop-release-Windows-X64") }, ended] });
  assert.equal(waiting.status, 0, waiting.out);
  assert.equal(waiting.sleeps, 1, "a build that is still running keeps the wait");
  assert.deepEqual(attached(waiting.uploads), everything);
});

test("one failed read, download or upload does not end the job; the loop tries again and attaches every platform", { skip }, () => {
  // The first state has a platform that is not there yet, so the job needs a second pass whatever fails in the first.
  for (const key of ["jobs-native", "jobs-mac", "jobs-linux", "artifacts:desktop-release-macOS-X64", "download:desktop-release-macOS-X64"]) {
    const result = run({ states: [windowsMissing, ended], failures: { [key]: [1] } });
    assert.equal(result.status, 0, `${key}: ${result.out}`);
    assert.match(result.out, /All 4 platforms attached\./, key);
    assert.deepEqual(attached(result.uploads), everything, key);
    assert.ok(result.sleeps >= 1, `${key}: it took another pass`);
    assert.ok(result.uploads.every(line => line.includes(" clobber ")), `${key}: every upload is a clobber upload, so a repeat replaces and never duplicates`);
  }
  const upload = run({ states: [ended], failures: { "upload:desktop-release-Linux-X64": [1] } });
  assert.equal(upload.status, 0, upload.out);
  assert.deepEqual(attached(upload.uploads), everything);
  assert.equal(upload.sleeps, 1, "the failed upload is tried again after one wait");
  assert.deepEqual(upload.uploads.filter(line => line.endsWith("Linux-X64")), ["fail clobber desktop-release-Linux-X64", "ok clobber desktop-release-Linux-X64"]);
});

test("a failed read is never taken as \"no build is running\", \"nothing is missing\" or final", { skip }, () => {
  // The Windows build is still running and has staged nothing. If the failed read of the jobs counted as "no build is running",
  // Linux has ended, so the pass would be final and end with "Builds ended without installers".
  const jobs = run({ states: [windowsRunning, ended], failures: { "jobs-native": [1] } });
  assert.equal(jobs.status, 0, jobs.out);
  assert.doesNotMatch(jobs.out, /Builds ended without installers/);
  assert.equal(jobs.sleeps, 1);
  assert.deepEqual(attached(jobs.uploads), everything);
  // Every build has ended and the macOS artifact exists. If the failed read of the artifact list counted as "no such artifact",
  // the pass would be final with that platform missing and would end with the same error.
  const artifacts = run({ states: [ended], failures: { "artifacts:desktop-release-macOS-X64": [1] } });
  assert.ok(artifacts.sleeps >= 1);
  assert.equal(artifacts.status, 0, artifacts.out);
  assert.doesNotMatch(artifacts.out, /Builds ended without installers/);
  assert.deepEqual(attached(artifacts.uploads), everything);
  const linux = run({ states: [{ jobs: [...nativeDone, ["linux-package", done, "success"]], artifacts: without("desktop-release-Linux-X64") }, ended], failures: { "jobs-linux": [1] } });
  assert.ok(linux.sleeps >= 1);
  assert.equal(linux.status, 0, linux.out);
  assert.doesNotMatch(linux.out, /Builds ended without installers/);
});

test("a read that keeps failing ends the job after the bound, with a line that names the call", { skip }, () => {
  const jobs = run({ states: [windowsMissing], failures: { "jobs-native": "always" } });
  assert.equal(jobs.status, 1, jobs.out);
  assert.equal(jobs.sleeps, BOUND - 1, "it gives up at the last failed pass without waiting again");
  assert.match(jobs.out, new RegExp(`::error::.*${BOUND} passes in a row.*native builds`));
  assert.doesNotMatch(jobs.out, /Builds ended without installers/, "a read that could not be made is not reported as a missing platform");
  assert.deepEqual(attached(jobs.uploads), without("desktop-release-Windows-X64").sort(), "what could be read is attached");
  const mac = run({ states: [windowsMissing], failures: { "jobs-mac": "always" } });
  assert.equal(mac.status, 1, mac.out);
  assert.equal(mac.sleeps, BOUND - 1);
  assert.match(mac.out, new RegExp(`::error::.*${BOUND} passes in a row.*macOS jobs`));
  const linux = run({ states: [windowsMissing], failures: { "jobs-linux": "always" } });
  assert.equal(linux.status, 1, linux.out);
  assert.equal(linux.sleeps, BOUND - 1);
  assert.match(linux.out, new RegExp(`::error::.*${BOUND} passes in a row.*Linux`));
  const artifact = run({ states: [ended], failures: { "artifacts:desktop-release-Windows-X64": "always" } });
  assert.equal(artifact.status, 1, artifact.out);
  assert.equal(artifact.sleeps, BOUND - 1);
  assert.match(artifact.out.split("::error::").at(-1)!, new RegExp(`${BOUND} passes in a row.*desktop-release-Windows-X64`));
  assert.doesNotMatch(artifact.out, /Builds ended without installers/, "a platform that could not be read is not reported as missing");
  assert.deepEqual(attached(artifact.uploads), without("desktop-release-Windows-X64").sort(), "the platforms that could be read are attached first");
  const download = run({ states: [ended], failures: { "download:desktop-release-Windows-X64": "always" } });
  assert.equal(download.status, 1, download.out);
  assert.match(download.out.split("::error::").at(-1)!, new RegExp(`${BOUND} passes in a row.*download.*desktop-release-Windows-X64`));
});

test("every platform attached ends the wait even when a read of the jobs keeps failing", { skip }, () => {
  // Nothing is missing is known from the loop's own uploads, so no read is needed to say so.
  for (const key of ["jobs-native", "jobs-mac", "jobs-linux"]) {
    const result = run({ states: [ended], failures: { [key]: "always" } });
    assert.equal(result.status, 0, `${key}: ${result.out}`);
    assert.match(result.out, /All 4 platforms attached\./, key);
    assert.deepEqual(attached(result.uploads), everything, key);
    assert.equal(result.sleeps, 0, key);
  }
});

test("a pass without a failed read starts the count again", { skip }, () => {
  // Calls 1 to 39 fail except every twentieth, so 37 passes fail in all and never 20 in a row. The builds are running throughout.
  const failing: number[] = [];
  for (let n = 1; n <= 39; n++) if (n % BOUND !== 0) failing.push(n);
  const flaky = run({ states: [windowsRunning, ended], perState: 41, failures: { "jobs-native": failing } });
  assert.equal(flaky.status, 0, flaky.out);
  assert.equal(flaky.sleeps, 41);
  assert.deepEqual(attached(flaky.uploads), everything);
});

test("builds that end without a platform still fail with the existing error, also after a failed read", { skip }, () => {
  const missing: State = { jobs: [...nativeDone, ...macDone, ...linuxDone], artifacts: without("desktop-release-macOS-X64") };
  const plain = run({ states: [missing] });
  assert.equal(plain.status, 1, plain.out);
  assert.match(plain.out, /::error::Builds ended without installers for: desktop-release-macOS-X64/);
  assert.equal(plain.sleeps, 0);
  const afterFailure = run({ states: [missing], failures: { "jobs-native": [1] } });
  assert.equal(afterFailure.status, 1, afterFailure.out);
  assert.match(afterFailure.out, /::error::Builds ended without installers for: desktop-release-macOS-X64/);
  assert.equal(afterFailure.sleeps, 1, "the failed read cost one pass and nothing else");
  assert.equal(afterFailure.out.split("::error::").length, 2, "one error, not two");
});

test("an upload that keeps failing ends the job after three tries of the same clobber upload, and names it", { skip }, () => {
  const result = run({ states: [ended], failures: { "upload:desktop-release-Linux-X64": "always" } });
  assert.equal(result.status, 1, result.out);
  assert.equal(result.uploads.filter(line => line.startsWith("fail ")).length, UPLOAD_TRIES);
  assert.ok(result.uploads.every(line => line.includes(" clobber ")), "never a plain upload");
  assert.match(result.out, new RegExp(`::error::.*upload of the installers from desktop-release-Linux-X64.*failed ${UPLOAD_TRIES} times`));
  assert.equal(result.sleeps, UPLOAD_TRIES - 1);
});

const UPLOAD = "desktop-release-Linux-X64";
const where = "(https://uploads.github.com/repos/owner/repo/releases/1/assets?name=file)";

test("a failed upload shows gh's own message on every try and in the error that ends the job", { skip }, () => {
  // gh exits 1 whatever the status, and its text differs by version and by path, so the step cannot tell a refusal from a server
  // failure. It does not guess: it tries the same clobber upload up to three times and never hides what gh said.
  for (const text of [`HTTP 422: Validation Failed ${where}`, `HTTP 403: Resource not accessible by integration ${where}`, `non-200 OK status code: 422 Unprocessable Content body: "{}"`, `Post "https://uploads.github.com/x": EOF`]) {
    const result = run({ states: [ended], failures: { [`upload:${UPLOAD}`]: "always" }, uploadErrors: { [UPLOAD]: text } });
    assert.equal(result.status, 1, `${text}: ${result.out}`);
    assert.equal(result.uploads.filter(line => line.startsWith("fail ")).length, UPLOAD_TRIES, text);
    assert.equal(result.out.split(text).length - 1, UPLOAD_TRIES + 1, `${text}: once per try in the log and once in the error line`);
    const error = result.out.split("::error::").at(-1)!;
    assert.ok(error.includes(`upload of the installers from ${UPLOAD}`) && error.includes(`failed ${UPLOAD_TRIES} times`) && error.includes(`gh said: ${text}`), `${text}: the error line names the upload and carries gh's message`);
  }
});

test("a failed upload that works on the next try leaves no error and attaches the platform", { skip }, () => {
  for (const status of ["500", "502", "503", "504"]) {
    const result = run({ states: [ended], failures: { [`upload:${UPLOAD}`]: [1] }, uploadErrors: { [UPLOAD]: `HTTP ${status}: ${status} Server Error ${where}` } });
    assert.equal(result.status, 0, `${status}: ${result.out}`);
    assert.deepEqual(attached(result.uploads), everything, status);
    assert.equal(result.sleeps, 1, `${status}: one wait, then the same upload again`);
    assert.doesNotMatch(result.out, /::error::/, status);
  }
});

test("platforms attached earlier in a pass stay attached when a later call in the same pass fails", { skip }, () => {
  // Linux is uploaded before the macOS lookup fails. The next pass must not upload Linux again.
  const result = run({ states: [windowsMissing, ended], failures: { "artifacts:desktop-release-macOS-X64": [1] } });
  assert.equal(result.status, 0, result.out);
  assert.equal(result.uploads.filter(line => line.endsWith("Linux-X64")).length, 1, "Linux is uploaded once");
  assert.equal(result.uploads.length, 4, "every platform is uploaded once");
});
