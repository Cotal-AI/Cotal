/** Exercise update preferences through the shipped CLI without touching the host supervisor. */
import strictAssert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync, statSync, rmSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { fileURLToPath } from "node:url";
import { acquireLock } from "@cotal-ai/core";
import { killAndAwaitExit, skipSuite } from "@cotal-ai/smoke-kit";
import { daemonPaths } from "../daemon/endpoint.js";
import { renderDaemonUnit, unitReceiptFile } from "../daemon/install.js";
import { countedAssert, emitSentinel } from "./sentinel.mjs";

if (process.platform !== "linux") skipSuite("automatic update service guidance: Linux only");
const counted = countedAssert(strictAssert);
const assert: typeof strictAssert = counted.assert as typeof strictAssert;
const repo = join(dirname(fileURLToPath(import.meta.url)), "../..");
const cli = join(repo, "bin/dist/cotal.js");
const root = mkdtempSync(join(tmpdir(), "uas-"));
const home = join(root, "home"), config = join(root, "config"), runtime = join(root, "run"), native = join(root, "native");
const missing = join(root, "missing");
for (const dir of [home, config, runtime, native, missing, join(root, "tmp")]) mkdirSync(dir, { mode: 0o700 });
const nativeLog = join(root, "native.log");
const platform = join(root, "platform.mjs");
const ownershipDelayMs = 12_000;
writeFileSync(platform, `
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import workers from 'node:worker_threads';
const { existsSync, lstatSync } = fs;
fs.existsSync = (file) => file === '/run/systemd/system' ? process.env.SMOKE_SYSTEMD !== 'absent' : existsSync(file);
fs.lstatSync = (file, ...args) => {
  if (file === '/run/user/' + process.geteuid() && !process.env.XDG_RUNTIME_DIR)
    throw Object.assign(new Error('missing default runtime directory'), { code: 'ENOENT' });
  return lstatSync(file, ...args);
};
if (process.env.SMOKE_DELAY_OWNERSHIP === '1') {
  const Worker = workers.Worker;
  workers.Worker = class extends Worker {
    constructor(source, options) {
      const ownership = options?.eval && options.workerData?.module?.endsWith('/daemon/install.js');
      super(ownership ? 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${ownershipDelayMs});\\n' + source : source, options);
    }
  };
}
syncBuiltinESMExports();
process.execArgv = [];
`);
const env: NodeJS.ProcessEnv = {
  PATH: [native, ...(process.env.PATH ?? "").split(":").filter(isAbsolute)].join(":"), HOME: home, USER: "smoke", LOGNAME: "smoke",
  XDG_CONFIG_HOME: config, XDG_RUNTIME_DIR: runtime, XDG_DATA_HOME: join(root, "data"),
  XDG_STATE_HOME: join(root, "state"), XDG_CACHE_HOME: join(root, "cache"),
  COTAL_HOME: home, TMPDIR: join(root, "tmp"), COTAL_ALLOW_CHECKOUT_SEED: "1", COTAL_SKIP_CONNECTOR_SEED: "1",
  COTAL_TELEMETRY: "off", DO_NOT_TRACK: "1", NO_COLOR: "1",
};
for (const tool of ["systemctl", "loginctl", "launchctl", "schtasks"]) {
  writeFileSync(join(native, tool), `#!${process.execPath}\nconst fs = require('node:fs'); const args = process.argv.slice(2);\nfs.appendFileSync(${JSON.stringify(nativeLog)}, JSON.stringify({tool:${JSON.stringify(tool)},args})+'\\n');\nif (${JSON.stringify(tool)} === 'systemctl' && args.join(' ') === '--user show-environment') { if (process.env.SMOKE_SYSTEMD === 'bus-down') process.exit(1); console.log(${JSON.stringify(`HOME=${home}\nXDG_CONFIG_HOME=${config}`)}); } else { process.exit(99); }\n`, { mode: 0o700 });
}
const version = JSON.parse(readFileSync(join(repo, "bin/package.json"), "utf8")).version as string;
const seed = join(config, "cotal/seed");
mkdirSync(seed, { recursive: true, mode: 0o700 });
for (const file of ["authority.json", "authority.bak.json"]) writeFileSync(join(seed, file), JSON.stringify({ everSeeded: ["claude", "opencode", "codex", "hermes", "jcode", "pi", "web"] }), { mode: 0o600 });
writeFileSync(join(seed, "witness.json"), JSON.stringify({ initialized: true, firstGeneration: version }), { mode: 0o600 });
writeFileSync(join(seed, "stamp.json"), JSON.stringify({ generation: version }), { mode: 0o600 });
function run(args: string[], overrides: NodeJS.ProcessEnv = {}) {
  const result = spawnSync(process.execPath, ["--import", platform, cli, ...args], { cwd: root, env: { ...env, ...overrides }, encoding: "utf8", timeout: 15_000 });
  assert.ifError(result.error);
  return { code: result.status, text: `${result.stdout}${result.stderr}`.trim() };
}
function preference(args: string[], overrides?: NodeJS.ProcessEnv): string {
  const result = run(["update", ...args], overrides);
  assert.equal(result.code, 0, result.text);
  console.log(`${args.join(" ")}: ${result.text}`);
  return result.text;
}
const saved = () => JSON.parse(readFileSync(join(home, "update-settings.json"), "utf8"));

// Positive controls precede the regression assertion, including on the unchanged implementation.
assert.equal(preference(["--auto", "off"]), "Automatic updates: off");
assert.equal(preference(["--auto"]), "Automatic updates: off");
assert.equal(saved().auto, false);
assert.equal(preference(["--notify", "on"]), "Update notices: on");
const emptyManager = run(["update", "--notify", "off", "--on", ""]);
assert.equal(emptyManager.code, 1, emptyManager.text);
assert.match(emptyManager.text, /without other update flags/);
assert.equal(preference(["--notify"]), "Update notices: on");
assert.equal(existsSync(nativeLog), false);
console.log("PASS off/read and notify preserve preferences without native service calls");
const enabled = preference(["--auto", "on"]);
const read = preference(["--auto"]);
assert.equal(saved().auto, true);
for (const text of [enabled, read]) {
  assert.match(text, /^Automatic updates: on\n/);
  assert.match(text, /cotal daemon install/, "missing schedule must name the installation command");
}
assert.equal(existsSync(nativeLog), false, "missing daemon guidance must not call a service manager");
const absent = run(["daemon", "status", "--json"]);
assert.equal(absent.code, 2, absent.text);
assert.match(absent.text, /NOT_RUNNING/);
// Status asks the user manager whether it answers so it can name setup or start; that read changes nothing.
const statusCalls = existsSync(nativeLog) ? readFileSync(nativeLog, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
assert.deepEqual(statusCalls, [{ tool: "systemctl", args: ["--user", "show-environment"] }], "status with no daemon only probes the user manager");
rmSync(nativeLog);
console.log("OBSERVED no daemon endpoint, saved auto=true, and successful preference write/read");
assert.match(preference(["--auto"], { XDG_RUNTIME_DIR: undefined }), /cotal daemon install/);
for (const overrides of [{ PATH: missing }, { SMOKE_SYSTEMD: "absent", XDG_RUNTIME_DIR: undefined }]) {
  for (const args of [["install", "--dry-run"], ["setup", "--no-input"]]) {
    const result = run(["daemon", ...args, "--json"], overrides);
    assert.equal(result.code, 2, result.text);
    const { error } = JSON.parse(result.text);
    assert.equal(error.code, "UNSUPPORTED");
    assert.match(error.message, /requires systemd/);
    assert.match(error.remedy, /If no daemon is installed or running.*cotal daemon serve/);
    assert.match(error.remedy, /cotal update --self/);
  }
  const advice = preference(["--auto"], overrides);
  assert.match(advice, /requires systemd/);
  assert.doesNotMatch(advice, /cotal daemon install/);
}
const noRuntime = JSON.parse(run(["daemon", "status", "--json"], { XDG_RUNTIME_DIR: undefined }).text);
assert.equal(noRuntime.error.cause.code, "NO_RUNTIME_DIR");
assert.match(noRuntime.error.remedy, /systemd-logind or pam_rundir.*0700.*XDG_RUNTIME_DIR/);
assert.equal(existsSync(nativeLog), false, "unsupported installs and setup do not query the supervisor");
assert.equal(preference(["--auto"], { COTAL_NO_UPDATE_CHECK: "1" }), "Automatic updates: on (disabled by COTAL_NO_UPDATE_CHECK=1)");
{
  const notifyJson = JSON.parse(preference(["--notify", "--json"]));
  assert.equal(notifyJson.outcome, "ok");
  assert.deepEqual(notifyJson.result, {
    kind: "update-preference", preference: "notify", enabled: true, effective: true,
    disabledByEnv: false, advice: null, file: join(home, "update-settings.json"),
  });
  const autoJson = JSON.parse(preference(["--auto", "--json"]));
  assert.equal(autoJson.outcome, "ok");
  assert.equal(autoJson.result?.preference, "auto");
  assert.equal(autoJson.result?.enabled, true);
  assert.match(String(autoJson.result?.advice ?? ""), /cotal daemon install/);
  assert.equal(preference(["--notify", "--plain"]), "Update notices: on");
  const noopJson = JSON.parse(preference(["--notify", "on", "--json"]));
  assert.equal(noopJson.outcome, "no-op");
}

const help = run(["update", "--help"]);
assert.equal(help.code, 0, help.text);
assert.match(help.text, /^  (?:pnpm )?cotal update --auto \[off\|on\]/m);
assert.match(help.text, /^  (?:pnpm )?cotal update --notify \[off\|on\]/m);
assert.doesNotMatch(help.text, /^  (?:pnpm )?cotal update \[off\|on\]/m);

const settingsFile = join(home, "update-settings.json");
const backups = () => readdirSync(home).filter(name => name.startsWith("update-settings.json.corrupt."));
// Each damaged file and what it still vouches for: a v1 record with one valid boolean keeps that value.
const damaged: { contents: string | Buffer; known: { auto?: boolean; notify?: boolean } }[] = [
  ...["{garbage", "", "[]", "null", '{"auto":"yes"}', Buffer.from([0xff, 0x7b])].map(contents => ({ contents, known: {} })),
  { contents: '{"v":1,"auto":"off","notify":false}', known: { notify: false } },
];
for (const { contents, known } of damaged) {
  for (const args of [["--notify", "on"], ["--notify", "off"], ["--auto", "off"], ["--auto", "on"]]) {
    const before = backups();
    writeFileSync(settingsFile, contents, { mode: 0o600 });
    const text = preference(args);
    const added = backups().filter(name => !before.includes(name));
    assert.equal(added.length, 1, "each damaged file gets a separate named copy");
    const backup = join(home, added[0]!);
    assert.deepEqual(readFileSync(backup), Buffer.from(contents), "backup preserves original bytes");
    assert.equal(statSync(backup).mode & 0o777, 0o600);
    assert.equal(statSync(settingsFile).mode & 0o777, 0o600);
    assert.equal(text.split("\n").filter(line => line.startsWith("Damaged update settings were copied to ")).length, 1);
    assert.ok(text.includes(backup), "recovery line names the full backup path");
    const key = args[0] === "--auto" ? "auto" : "notify", other = key === "auto" ? "notify" : "auto";
    const expected: Record<string, unknown> = { v: 1, [key]: args[1] === "on", [other]: known[other] ?? false };
    if (known[other] === undefined) expected.unknown = [other];
    assert.deepEqual(saved(), expected, "the chosen field is saved and an unknown sibling stays off and marked");
    assert.equal(preference([args[0]!]).includes("Damaged update settings"), false, "repaired reads do not recover again");
    assert.deepEqual(readFileSync(backup), Buffer.from(contents), "later reads leave backup intact");
    assert.equal(backups().length, before.length + 1);
  }
  for (const flag of ["--notify", "--auto"]) {
    const before = backups();
    writeFileSync(settingsFile, contents, { mode: 0o600 });
    const key = flag === "--auto" ? "auto" : "notify";
    assert.equal(preference([flag]), `${key === "auto" ? "Automatic updates" : "Update notices"}: ${known[key] === true ? "on" : "off"}`, "an unknown choice reads as off");
    assert.deepEqual(readFileSync(settingsFile), Buffer.from(contents), "a plain query does not rewrite damaged settings");
    assert.equal(backups().length, before.length, "a plain query makes no copy");
  }
}
{
  // A live holder of the settings lock: this process, through the same core lock the writer takes.
  const held = acquireLock(join(home, "update-settings.lock"), { label: "smoke holder", waitMs: 0 });
  try {
    writeFileSync(settingsFile, JSON.stringify({ v: 1, auto: false, notify: false }), { mode: 0o600 });
    const before = readFileSync(settingsFile);
    const result = run(["update", "--auto", "on", "--json"]);
    assert.equal(result.code, 2, "a choice that meets a held settings lock is refused at the boundary");
    const refusal = JSON.parse(result.text).error;
    assert.equal(refusal?.code, "CONFLICT");
    assert.equal(refusal?.cause, undefined, "the refusal carries no internal reason");
    assert.deepEqual(readFileSync(settingsFile), before, "a refused choice leaves the settings unchanged");
  } finally { held.release(); }
}
{
  const future = '{"v":2,"auto":false,"notify":false}';
  const before = backups();
  writeFileSync(settingsFile, future, { mode: 0o600 });
  for (const args of [["--auto", "on"], ["--notify", "off"]]) {
    const result = run(["update", ...args]);
    assert.notEqual(result.code, 0, "settings of an unsupported version are not written over");
    assert.equal(readFileSync(settingsFile, "utf8"), future);
    assert.equal(backups().length, before.length);
  }
  // The refused file stays as it was, so the cells after this block start from a readable record again.
  writeFileSync(settingsFile, JSON.stringify({ v: 1, auto: true, notify: true }), { mode: 0o600 });
}
preference(["--notify", "off"]);
preference(["--auto", "off"]);
assert.deepEqual(saved(), { v: 1, auto: false, notify: false }, "valid choices preserve the independent preference");
const backupCount = backups().length;
rmSync(settingsFile);
mkdirSync(settingsFile, { mode: 0o700 });
try {
  const result = run(["update", "--notify", "on"]);
  assert.notEqual(result.code, 0, "filesystem read errors must not reset settings");
  assert.equal(statSync(settingsFile).isDirectory(), true);
  assert.equal(backups().length, backupCount);
  assert.doesNotMatch(result.text, /Damaged update settings/);
} finally { rmSync(settingsFile, { recursive: true }); }
writeFileSync(settingsFile, "{garbage", { mode: 0o600 });
chmodSync(settingsFile, 0o000);
try {
  const result = run(["update", "--auto", "off"]);
  assert.notEqual(result.code, 0, "an unreadable file must not reset settings");
  assert.equal(backups().length, backupCount);
  assert.doesNotMatch(result.text, /Damaged update settings/);
} finally { chmodSync(settingsFile, 0o600); }
assert.equal(readFileSync(settingsFile, "utf8"), "{garbage");
writeFileSync(settingsFile, JSON.stringify({ v: 1, auto: true, notify: true }), { mode: 0o600 });
assert.equal(existsSync(nativeLog), false, "recovery does not invoke native service tools");
console.log("PASS damaged preference writes keep the original bytes, never turn an unknown choice on, and keep filesystem failures visible");

let child: ChildProcess | undefined;
async function stop() {
  if (child) { await killAndAwaitExit(child); child = undefined; }
}
async function start(owned: boolean, slowOwnership = false) {
  const readyDeadline = performance.now() + 10_000;
  const daemon = child = spawn(process.execPath, [...(slowOwnership ? ["--import", platform] : []), cli, "daemon", "serve"], {
    cwd: root, env: { ...env, ...(owned ? { COTAL_DAEMON_NATIVE_SERVICE: "1" } : {}), ...(slowOwnership ? { SMOKE_DELAY_OWNERSHIP: "1" } : {}) }, stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  daemon.stdout!.on("data", chunk => { output += String(chunk); });
  daemon.stderr!.on("data", chunk => { output += String(chunk); });
  async function waitForLog(line: string, deadline: number) {
    while (!output.includes(line)) {
      if (daemon.exitCode !== null || daemon.signalCode !== null) throw new Error(`daemon exited: ${output}`);
      if (performance.now() >= deadline) throw new Error(`daemon did not log ${line}: ${output}`);
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
  await waitForLog("daemon ready at", readyDeadline);
  // The native ownership worker has a 65-second timeout and starts after readiness.
  await waitForLog(`native ownership ${owned ? "owned: verified" : "not-owned: marker-absent"}`,
    owned ? performance.now() + 70_000 : readyDeadline);
}
try {
  await start(false);
  assert.equal(JSON.parse(run(["daemon", "status", "--json"]).text).result.update.automatic, false);
  assert.match(preference(["--auto"]), /cotal daemon install/, "foreground daemon cannot own the unattended schedule");
  const otherHome = join(root, "other-home");
  mkdirSync(otherHome, { mode: 0o700 });
  const otherEnv = { COTAL_HOME: otherHome };
  const foreign = run(["daemon", "status", "--json"], otherEnv);
  assert.equal(foreign.code, 2, foreign.text);
  assert.equal(JSON.parse(foreign.text).error.cause.code, "PEER_NOT_LOCK_OWNER");
  const ownerSettings = readFileSync(settingsFile, "utf8");
  assert.equal(JSON.parse(preference(["--auto", "off", "--json"], otherEnv)).result.enabled, false);
  for (const args of [["--auto", "on", "--json"], ["--auto", "--json"]]) {
    const result = JSON.parse(preference(args, otherEnv));
    assert.equal(result.outcome, "ok");
    assert.equal(result.result.enabled, true);
    assert.equal(result.result.file, join(otherHome, "update-settings.json"));
    assert.match(result.result.advice, /^Could not check the automatic update schedule: .*nothing was sent\.$/);
  }
  assert.equal(JSON.parse(readFileSync(join(otherHome, "update-settings.json"), "utf8")).auto, true);
  assert.equal(readFileSync(settingsFile, "utf8"), ownerSettings);
  await stop();
  // Render a receipt and unit only. No install, start or registration command is invoked.
  const originalEnv = { ...process.env }, argv = process.argv, execArgv = process.execArgv;
  try {
    Object.assign(process.env, env);
    process.argv = [process.execPath, cli];
    process.execArgv = [];
    const unit = renderDaemonUnit(join(config, "systemd/user"), undefined);
    mkdirSync(dirname(unit.unitPath), { recursive: true, mode: 0o700 });
    writeFileSync(unit.unitPath, unit.bytes, { mode: 0o600 });
    const receipt = unitReceiptFile(daemonPaths(env, home));
    mkdirSync(dirname(receipt), { recursive: true, mode: 0o700 });
    writeFileSync(receipt, JSON.stringify({ v: 1, mechanism: "systemd-user", unit: unit.unit, unitPath: unit.unitPath, unitSha256: unit.sha256, installedAt: new Date().toISOString() }), { mode: 0o600 });
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
    Object.assign(process.env, originalEnv);
    process.argv = argv; process.execArgv = execArgv;
  }
  await start(true);
  const status = JSON.parse(run(["daemon", "status", "--json"]).text).result.update;
  assert.equal(status.automatic, true);
  assert.equal(typeof status.nextAttempt, "string");
  assert.equal(preference(["--auto", "on"]), "Automatic updates: on");
  assert.equal(preference(["--auto"]), "Automatic updates: on");
  assert.equal(preference(["--auto"], { PATH: missing, SMOKE_SYSTEMD: "absent" }), "Automatic updates: on");
  const nextRelease = "99.0.0";
  const stopReason = `version ${nextRelease} failed twice; waiting for a newer version or manual update`;
  const now = Date.now();
  writeFileSync(join(home, "update-check.json"), JSON.stringify({ v: 1, latest: nextRelease, attemptedAt: now, checkedAt: now, firstSeenAt: now }), { mode: 0o600 });
  writeFileSync(join(home, "update-attempt.json"), JSON.stringify({ version: nextRelease, failures: 2, result: stopReason, next: Date.now() + 3600_000 }), { mode: 0o600 });
  const stopped = JSON.parse(run(["daemon", "status", "--json"]).text).result.update;
  assert.equal(stopped.lastResult, stopReason);
  assert.equal(stopped.nextAttempt, undefined);
  assert.equal(preference(["--auto"]), `Automatic updates: on\n${stopReason}`);
  assert.equal(JSON.parse(preference(["--auto", "--json"])).result.advice, stopReason);
  await stop();
  writeFileSync(join(home, "update-attempt.json"), "{unreadable", { mode: 0o600 });
  const slowStart = performance.now();
  await start(true, true);
  assert.ok(performance.now() - slowStart >= ownershipDelayMs, "live ownership verification waited for the delayed worker");
  const paused = JSON.parse(run(["daemon", "status", "--json"]).text).result.update;
  assert.equal(paused.automatic, true, "eligibility alone does not prove an active schedule");
  assert.equal(typeof paused.nextAttempt, "string");
  assert.match(paused.lastResult, /Damaged update attempt saved to .*; automatic updates will retry/);
  const attemptBackup = readdirSync(home).find(name => name.startsWith("update-attempt.json.corrupt."));
  assert.ok(attemptBackup);
  assert.equal(readFileSync(join(home, attemptBackup), "utf8"), "{unreadable");
  console.log("RECOVERED", JSON.stringify(paused));
  for (const args of [["--auto", "on"], ["--auto"]]) {
    const text = preference(args);
    assert.equal(text, "Automatic updates: on");
    assert.equal(saved().auto, true);
  }
  console.log("PASS damaged attempt record retained and automatic schedule restored");
  assert.equal(preference(["--auto", "off"]), "Automatic updates: off");
  assert.equal(saved().auto, false);
  const busDown = run(["daemon", "install", "--dry-run", "--json"], { SMOKE_SYSTEMD: "bus-down" });
  assert.equal(busDown.code, 2, busDown.text);
  assert.equal(JSON.parse(busDown.text).error.code, "DEPENDENCY_UNAVAILABLE");
  assert.match(JSON.parse(busDown.text).error.remedy, /logged-in session/);
  const calls = readFileSync(nativeLog, "utf8").trim().split("\n").map(line => JSON.parse(line));
  const managerProbe = { tool: "systemctl", args: ["--user", "show-environment"] };
  const lingerProbe = { tool: "loginctl", args: ["show-user", env.USER, "--property=Linger", "--no-ask-password", "--no-pager"] };
  assert.ok(calls.some(call => isDeepStrictEqual(call, managerProbe)), "dry run must check the user manager");
  const unexpected = calls.filter(call => ![managerProbe, lingerProbe].some(probe => isDeepStrictEqual(call, probe)));
  assert.deepEqual(unexpected, [], "only read-only user manager and autostart probes are allowed");
  console.log("PASS only an active verified native schedule suppresses advisory, and no native mutation occurred");
} finally { await stop(); }
emitSentinel({ passed: counted.cells(), failed: 0 });
