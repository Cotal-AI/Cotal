/** Explicit opt-in lifecycle of a real per-user service on disposable hosts.
 * Linux also accepts COTAL_TEST_DISPOSABLE_USER_SERVICE=1 for a dedicated test user.
 * Uses the built CLI and its ownership checks. Never signs in, connects, or force-removes a job.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { smokeTelemetryEnv } from "../../packages/smoke-kit/src/telemetry-env.mjs";

const disposableLinux = process.platform === "linux" && process.env.COTAL_TEST_DISPOSABLE_USER_SERVICE === "1";
if (process.env.COTAL_TEST_REAL_SERVICE !== "1" || (!disposableLinux && (process.env.GITHUB_ACTIONS !== "true"
  || process.env.RUNNER_ENVIRONMENT !== "github-hosted"))
  || !["linux", "darwin", "win32"].includes(process.platform) || !process.env.RUNNER_TEMP) {
  console.error("REFUSED: real daemon service tests require explicit opt-in on a disposable GitHub-hosted runner or dedicated Linux test user.");
  process.exit(2);
}

const packageRoot = process.env.COTAL_TEST_PACKAGE_ROOT ? resolve(process.env.COTAL_TEST_PACKAGE_ROOT) : fileURLToPath(new URL("..", import.meta.url));
const cli = join(packageRoot, "dist", "cotal.js");
const installedImport = name => pathToFileURL(join(packageRoot, "dist", "daemon", name)).href;
if (process.platform === "darwin") {
  // The CLI install fixture supplies the same login-shell PATH the desktop bridge sends to install.
  const { discoverDesktopApplicationPath } = await import(installedImport("desktop-path.js"));
  process.env.PATH = (await discoverDesktopApplicationPath()).path;
}
const coreRoot = join(packageRoot, "node_modules", "@cotal-ai", "core");
const coreManifest = JSON.parse(readFileSync(join(coreRoot, "package.json"), "utf8"));
assert.equal(coreManifest.name, "@cotal-ai/core");
assert.equal(coreManifest.version, JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")).version);
const { mkSecretDir } = await import(pathToFileURL(join(coreRoot, "dist", "index.js")).href);
const { daemonPathsFor } = await import(installedImport("endpoint.js"));
assert.ok(existsSync(cli), "build the stock CLI first");
const root = realpathSync(mkdtempSync(join(process.env.RUNNER_TEMP, "cotal-service-")));
mkSecretDir(root);
const home = join(root, "daemon");
mkSecretDir(home);
const paths = daemonPathsFor(home);
const receipt = join(home, "service-unit.json");
const report = { platform: process.platform, checks: [], calls: [], cleanup: "not-needed" };
let plan;
let installAttempted = false;
let uninstallAttempted = false;
let uncertain = false;
let clean = false;

function check(name, condition, continueOnFailure = false) {
  report.checks.push({ name, passed: Boolean(condition) });
  if (!continueOnFailure) assert.ok(condition, name);
  else if (!condition) process.exitCode = 1;
}

function call(verb, ...flags) {
  return callWithEnv(smokeTelemetryEnv(), verb, ...flags);
}

function callWithEnv(env, verb, ...flags) {
  const child = spawnSync(process.execPath, [cli, "daemon", verb, "--daemon-home", home, "--json", ...flags], {
    env: smokeTelemetryEnv(env),
    encoding: "utf8", timeout: 120_000, maxBuffer: 256 * 1024, windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let body;
  try { body = JSON.parse(child.stdout); } catch { /* Recorded below without exposing raw native output. */ }
  const row = { verb, dryRun: flags.includes("--dry-run"), exit: child.status, signal: child.signal,
    outcome: body?.outcome, code: body?.error?.code, nativeCode: body?.error?.cause?.code,
    ...(body?.error ? { message: body.error.message, remedy: body.error.remedy } : {}) };
  report.calls.push(row);
  if (child.error || child.signal || child.status === null) {
    uncertain = true;
    throw new Error(`${verb}: command outcome unknown; retained for runner disposal`);
  }
  assert.equal(body?.schemaVersion, 1, `${verb}: expected CLI JSON envelope`);
  return { body, exit: child.status };
}

function ok(verb, ...flags) {
  const r = call(verb, ...flags);
  assert.equal(r.exit, 0, `${verb}: ${r.body.error?.code ?? r.body.outcome}`);
  assert.equal(r.body.outcome, "ok", `${verb}: expected confirmed success`);
  return r.body.result;
}

function desktop(op) {
  const child = spawnSync(process.execPath, [cli, "daemon", "desktop", "--daemon-home", home], {
    env: smokeTelemetryEnv(),
    encoding: "utf8", timeout: 300_000, maxBuffer: 256 * 1024, windowsHide: true,
    input: `${JSON.stringify(op)}\n`,
  });
  const frame = JSON.parse((child.stdout ?? "").trim().split("\n").at(-1) || "{}");
  report.calls.push({ verb: `desktop ${op.op}`, exit: child.status, ok: frame.ok, code: frame.error?.code });
  check(`desktop ${op.op} completes on the isolated installation`, child.status === 0 && frame.ok === true);
  return frame.result;
}

function recordDesktopBridge(fault) {
  const preload = join(root, "record-bridge-launches.mjs");
  const launches = join(root, "bridge-launches.jsonl");
  writeFileSync(preload, `
import childProcess from "node:child_process";
import { appendFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename } from "node:path";
const fault = ${JSON.stringify(fault ?? null)};
let createAttempted = false;
appendFileSync(${JSON.stringify(launches)}, "recording\\n");
for (const method of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) {
  const original = childProcess[method];
  childProcess[method] = function (file, ...args) {
    const program = method === "exec" || method === "execSync" ? "shell" : basename(String(file));
    appendFileSync(${JSON.stringify(launches)}, JSON.stringify({ method, program }) + "\\n");
    if (method === "spawnSync" && fault === "read" && program.toLowerCase() === "powershell.exe" && args[1]?.env?.COTAL_DAEMON_TASK) {
      return { status: 1, signal: null, stdout: "", stderr: "test task read refused" };
    }
    if (method === "spawnSync" && program.toLowerCase() === "schtasks.exe" && args[0]?.[0] === "/Create") {
      createAttempted = true;
      if (fault === "create-present") {
        const result = original.call(this, file, ...args);
        if (result.status !== 0) return result;
        return { status: 1, signal: null, stdout: "", stderr: "test create reported failure" };
      }
      if (fault === "create" || fault === "create-read") return { status: 1, signal: null, stdout: "", stderr: "test task registration refused" };
    }
    if (method === "spawnSync" && fault === "create-read" && createAttempted && program.toLowerCase() === "powershell.exe" && args[1]?.env?.COTAL_DAEMON_TASK) {
      return { status: 1, signal: null, stdout: "", stderr: "test follow-up read refused" };
    }
    if (method === "spawnSync" && fault === "run" && createAttempted && program.toLowerCase() === "schtasks.exe" && args[0]?.[0] === "/Run") {
      return { status: 1, signal: null, stdout: "", stderr: "test task run refused" };
    }
    return original.call(this, file, ...args);
  };
}
syncBuiltinESMExports();
`);
  const args = [cli, "daemon", "desktop", "--daemon-home", home];
  const env = smokeTelemetryEnv();
  const options = { env: { ...env, NODE_OPTIONS: [env.NODE_OPTIONS, `--import=${pathToFileURL(preload).href}`].filter(Boolean).join(" ") }, windowsHide: true };
  const instrumented = request => {
    writeFileSync(launches, "");
    const child = spawnSync(process.execPath, args, { ...options, encoding: "utf8", timeout: 120_000, input: `${JSON.stringify(request)}\n` });
    if (child.error) throw child.error;
    const frame = JSON.parse(child.stdout.trim().split("\n").at(-1));
    assert.equal(child.status, 0);
    return { ...frame, launches: readFileSync(launches, "utf8").trim() };
  };
  return { args, options, launches, instrumented };
}

async function checkDesktopStatusLaunches(pid) {
  const { args, options, launches, instrumented } = recordDesktopBridge();
  const status = instrumented({ op: "status" });
  check("desktop status answers from the installed daemon", status.ok === true && status.result.pid === pid);
  writeFileSync(launches, "");

  const watch = spawn(process.execPath, args, { ...options, stdio: ["pipe", "pipe", "ignore"] });
  const closed = once(watch, "close");
  const lines = createInterface({ input: watch.stdout });
  const deadline = setTimeout(() => watch.kill(), 120_000);
  try {
    watch.stdin.end('{"op":"status-watch"}\n');
    let updated = false;
    let first = true;
    const name = "Desktop status launch smoke";
    for await (const line of lines) {
      const pushed = JSON.parse(line);
      assert.equal(pushed.ok, true, `status-watch refused: ${pushed.error?.code}`);
      assert.equal(pushed.event, "status");
      assert.equal(pushed.result.pid, pid);
      if (first) {
        first = false;
        assert.equal(desktop({ op: "name", name }).computer, name);
      } else if (pushed.result.computer === name) {
        updated = true;
        break;
      }
    }
    check("desktop status-watch forwards the initial and changed status", updated);
  } finally {
    clearTimeout(deadline);
    lines.close();
    watch.kill();
    await closed;
  }
  const watchLaunches = readFileSync(launches, "utf8").trim();
  assert.deepEqual({ status: status.launches, watch: watchLaunches }, { status: "recording", watch: "recording" },
    "desktop status and status-watch must launch no child processes");
  const about = instrumented({ op: "about" });
  assert.equal(about.ok, true, `about refused: ${about.error?.code}`);
  assert.equal(about.result.ownership, undefined);
  if (process.platform === "darwin") {
    const recorded = about.launches.split("\n");
    const lookup = JSON.stringify({ method: "execFileSync", program: "scutil" });
    // The existing name lookup can try LocalHostName if ComputerName is unavailable.
    assert.deepEqual(recorded, recorded.length === 2 ? ["recording", lookup] : ["recording", lookup, lookup],
      "plain about may only run the macOS computer-name lookup");
  } else {
    assert.equal(about.launches, "recording", "plain about must launch no child processes");
  }
  const observed = instrumented({ op: "about", ownership: true });
  assert.equal(observed.ok, true, `ownership refused: ${observed.error?.code}`);
  assert.deepEqual(observed.result.ownership, { state: "same-installation" });
  const recorded = observed.launches.split("\n");
  assert.equal(recorded.shift(), "recording");
  const programs = recorded.map(line => JSON.parse(line).program.toLowerCase());
  const expected = process.platform === "win32" ? ["whoami.exe", "powershell.exe"] : [process.platform === "darwin" ? "launchctl" : "systemctl"];
  assert.deepEqual(programs, expected, "the ownership observation checks the recorded service once");
}

async function checkStoppedDesktopStatusLaunches() {
  const { instrumented } = recordDesktopBridge();
  check("desktop stops the installed service for the status probe", desktop({ op: "stop", confirm: true, agents: [] }).state === "stopped");
  await statusUntil(false);
  const status = instrumented({ op: "status" });
  const watch = instrumented({ op: "status-watch" });
  for (const [op, frame] of [["status", status], ["status-watch", watch]]) {
    check(`desktop ${op} reports an installed service stopped by the user`, frame.ok === false && frame.error?.code === "NOT_RUNNING"
      && frame.error.detail?.installed === true && frame.error.detail.stopped === "by-you");
  }
  assert.deepEqual({ status: status.launches, watch: watch.launches }, { status: "recording", watch: "recording" },
    "desktop status and status-watch must launch no child processes for a stopped service");
  check("desktop resumes the installed service after the status probe", desktop({ op: "start" }).state === "start-requested");
  await statusUntil(true);
}

async function checkDesktopControls() {
  const service = desktop({ op: "service" });
  check("Settings reads the active service's verified entry, version and empty roster", service.availability === "running"
    && equivalentPath(service.location, cli) && typeof service.version === "string" && service.agents?.length === 0);
  for (const op of ["stop", "restart"]) {
    const preview = desktop({ op });
    check(`Settings ${op} previews an empty roster`, preview.state === "needs-confirm" && preview.lines?.length === 0);
  }
  check("confirmed Settings Stop leaves the service registered", desktop({ op: "stop", confirm: true, agents: [] }).state === "stopped" && existsSync(receipt));
  await statusUntil(false);
  check("Settings reports the service stopped", desktop({ op: "service" }).availability === "stopped");
  check("confirmed Settings Restart starts the stopped service", desktop({ op: "restart", confirm: true, agents: [] }).state === "restarted");
  await statusUntil(true);
  desktop({ op: "stop", confirm: true, agents: [] });
  await statusUntil(false);
  check("Settings Start starts the installed service", desktop({ op: "start" }).state === "start-requested");
  await statusUntil(true);
}

function equivalentPath(a, b) {
  if (typeof a !== "string") return false;
  const [left, right] = [realpathSync(a), realpathSync(b)];
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

async function checkCorruptReceiptRecovery(first) {
  const sourceBefore = readFileSync(plan.unitPath);
  const receiptBefore = readFileSync(receipt);
  let restored = false;
  writeFileSync(receipt, '{"v":');
  try {
    check("a corrupt receipt for the installed service is not reported absent", desktop({ op: "service" }).availability === "unknown");
    const repair = desktop({ op: "repair-plan" });
    check("the in-app Repair offers to restore the service record", repair.steps.find(step => step.step === "service-owner")?.outcome === "fix");
    const applied = desktop({ op: "repair-apply", digest: repair.digest, consent: [] });
    check("Repair completes the service record step", !!applied.steps.find(step => step.step === "service-owner")?.changed);
    const recorded = JSON.parse(readFileSync(receipt, "utf8"));
    check("Repair records the verified service and leaves its definition unchanged", recorded.unit === plan.unit
      && recorded.unitSha256 === plan.sha256 && readFileSync(plan.unitPath).equals(sourceBefore));
    restored = true;
    const after = (await statusUntil(true)).body.result;
    check("receipt Repair preserves the running instance", after.pid === first.pid && after.startedAt === first.startedAt);
  } finally {
    // On the red path, return the fixture's original authority to its own cleanup.
    if (!restored) writeFileSync(receipt, receiptBefore);
  }
}

async function statusUntil(ready) {
  const deadline = Date.now() + 30_000;
  let r;
  do {
    r = call("status");
    if (ready ? r.exit === 0 && r.body.result?.state === "ready"
      : r.exit === 2 && r.body.error?.cause?.code === "NOT_RUNNING") return r;
    if (r.exit !== 0 && r.body.error?.cause?.code !== "NOT_RUNNING") break;
    await delay(500);
  } while (Date.now() < deadline);
  throw new Error(`status did not become ${ready ? "ready" : "NOT_RUNNING"}: ${r.body.error?.code ?? r.body.outcome}`);
}

/** Read only named systemd properties, never its process arguments or environment. */
function linuxUnit() {
  const child = spawnSync("/usr/bin/systemctl", ["--user", "show", plan.unit, "--all", "--no-pager",
    "--property=LoadState,ActiveState,FragmentPath,MainPID"], {
    encoding: "utf8", timeout: 10_000, maxBuffer: 16 * 1024, stdio: ["ignore", "pipe", "pipe"],
  });
  assert.ok(!child.error && !child.signal && (child.status === 0 || child.status === 4), "systemd property lookup completed");
  const entries = child.stdout.trim().split("\n").map(line => {
    const at = line.indexOf("=");
    assert.ok(at > 0, "systemd returned property assignments");
    return [line.slice(0, at), line.slice(at + 1)];
  });
  assert.deepEqual(entries.map(([key]) => key).sort(), ["ActiveState", "FragmentPath", "LoadState", "MainPID"]);
  return Object.fromEntries(entries);
}

function linuxUnitAbsent() {
  const unit = linuxUnit();
  return unit.LoadState === "not-found" && unit.ActiveState === "inactive"
    && unit.FragmentPath === "" && unit.MainPID === "0";
}

async function verifyRemoved() {
  check("receipt removed", !existsSync(receipt));
  check("service source removed", !existsSync(plan.unitPath));
  // macOS/Windows plans read the native job. Linux's plan only renders the unit, so also require
  // systemd's explicit not-found state. An arbitrary nonzero native exit is never absence proof.
  const absent = ok("install", "--dry-run");
  check("native supervisor confirms the same isolated name is absent", absent.state === "would-install"
    && absent.unit === plan.unit && absent.sha256 === plan.sha256
    && (process.platform !== "linux" || linuxUnitAbsent()));
  await statusUntil(false);
  check("local endpoint refuses NOT_RUNNING", true);
  clean = true;
  report.cleanup = "verified-removed";
}

try {
  plan = ok("install", "--dry-run");
  check("plan isolates the daemon home and native service", plan.daemonHome === home
    && plan.state === "would-install" && (process.platform === "darwin"
      ? /^ai\.cotal\.daemon\.[a-f0-9]{16}$/.test(plan.unit) && plan.mechanism === "launchd-agent"
      : process.platform === "win32"
        ? /^cotal-daemon-[a-f0-9]{16}-S-1-/.test(plan.unit) && plan.mechanism === "scheduled-task"
        : /^cotal-daemon-[a-f0-9]{16}\.service$/.test(plan.unit) && plan.mechanism === "systemd-user"));
  if (process.platform === "linux") {
    check("systemd confirms the isolated unit is absent before install", !existsSync(plan.unitPath) && linuxUnitAbsent());
    check("Linux plan uses the prepared lingering user service", plan.lingerAlready === true
      && plan.restart === "always" && plan.wantedBy === "default.target");
  }
  installAttempted = true;
  const installed = ok("install");
  check("install confirms the planned service", installed.state === "installed" && installed.unit === plan.unit);
  const recorded = JSON.parse(readFileSync(receipt, "utf8"));
  check("receipt records the planned source and home", recorded.unit === plan.unit
    && recorded.unitSha256 === plan.sha256 && recorded.unitPath === plan.unitPath && recorded.daemonHome === home);
  const first = (await statusUntil(true)).body.result;
  check("installed service answers with a PID and start time", Number.isInteger(first.pid) && first.pid > 0 && typeof first.startedAt === "string");
  await checkDesktopStatusLaunches(first.pid);
  if (process.platform === "win32" || (process.platform === "darwin" && process.env.COTAL_TEST_RECEIPT_RECOVERY === "1")) await checkCorruptReceiptRecovery(first);
  // The app's Background service log reads the file the native supervisor writes; drive the shipped reader.
  const logRead = spawnSync(process.execPath, [cli, "daemon", "desktop", "--daemon-home", home], {
    env: smokeTelemetryEnv(),
    encoding: "utf8", timeout: 60_000, maxBuffer: 256 * 1024, windowsHide: true, input: `${JSON.stringify({ op: "log" })}\n`,
  });
  const logFrame = JSON.parse((logRead.stdout ?? "").trim().split("\n").at(-1) || "{}");
  const logMode = existsSync(join(home, "daemon.log")) ? (statSync(join(home, "daemon.log")).mode & 0o777).toString(8) : "absent";
  report.calls.push({ verb: "desktop log", exit: logRead.status, ok: logFrame.ok, code: logFrame.error?.code, message: logFrame.error?.message, logMode });
  check("the app's service log view reads the installed service's log", logFrame.ok === true && typeof logFrame.result?.text === "string" && logFrame.result.text.length > 0);
  if (process.platform === "linux") {
    const unit = linuxUnit();
    check("systemd supervises the answering daemon from the recorded unit", unit.LoadState === "loaded"
      && unit.ActiveState === "active" && unit.FragmentPath === plan.unitPath && Number(unit.MainPID) === first.pid);
  }
  if (process.platform === "linux") {
    const sourceBefore = readFileSync(plan.unitPath);
    const receiptBefore = readFileSync(receipt);
    const repeated = ok("install");
    const unchanged = (await statusUntil(true)).body.result;
    check("repeated install verifies the existing service without restarting it", repeated.alreadyInstalled === true && unchanged.pid === first.pid && unchanged.startedAt === first.startedAt);
    check("repeated install leaves unit and receipt byte-identical", readFileSync(plan.unitPath).equals(sourceBefore) && readFileSync(receipt).equals(receiptBefore));
    const native = (...args) => {
      const result = spawnSync("/usr/bin/systemctl", ["--user", ...args], { encoding: "utf8", timeout: 120_000 });
      assert.equal(result.status, 0, `systemctl ${args[0]}: ${result.stderr}`);
      return result.stdout.trim();
    };
    check("native unit requires readiness within 60 seconds and keeps service running on child OOM", native("show", plan.unit, "--property=Type", "--value") === "notify"
      && native("show", plan.unit, "--property=TimeoutStartUSec", "--value") === "1min"
      && native("show", plan.unit, "--property=OOMPolicy", "--value") === "continue");
    const dropin = `${plan.unitPath}.d`;
    const hang = join(root, "startup-hang.mjs");
    writeFileSync(hang, "setInterval(() => {}, 1000); await new Promise(() => {});\n");
    native("stop", plan.unit);
    mkdirSync(dropin, { mode: 0o700 });
    try {
      writeFileSync(join(dropin, "startup-hang.conf"), `[Service]\nEnvironment="NODE_OPTIONS=--import=${hang}"\n`);
      native("daemon-reload");
      native("start", "--no-block", plan.unit);
      await delay(2000);
      const hungPid = native("show", plan.unit, "--property=MainPID", "--value");
      check("hung daemon remains in startup before the deadline", Number(hungPid) > 0
        && native("show", plan.unit, "--property=ActiveState", "--value") === "activating");
      // No updater or readiness observer runs here. Only the native service manager
      // can terminate this pre-import hang and start another process.
      const deadline = Date.now() + 100_000;
      let restarted = false;
      while (Date.now() < deadline) {
        if (Number(native("show", plan.unit, "--property=NRestarts", "--value")) > 0
          && native("show", plan.unit, "--property=MainPID", "--value") !== hungPid) { restarted = true; break; }
        await delay(1000);
      }
      check("systemd restarts a non-exiting startup hang without a live observer", restarted);
    } finally {
      native("stop", plan.unit);
      rmSync(join(dropin, "startup-hang.conf"));
      rmdirSync(dropin);
      native("daemon-reload");
      native("start", plan.unit);
    }
    await statusUntil(true);
    check("healthy daemon becomes ready again after the hang is removed", native("show", plan.unit, "--property=ActiveState", "--value") === "active");
  }
  await checkStoppedDesktopStatusLaunches();
  const beforeStart = (await statusUntil(true)).body.result;
  ok("start");
  const second = (await statusUntil(true)).body.result;
  check("start preserves the running instance", second.pid === beforeStart.pid && second.startedAt === beforeStart.startedAt);
  if (process.platform === "win32") {
    const seatRoot = join(packageRoot, "node_modules", "@cotal-ai", "seat");
    const seatManifest = JSON.parse(readFileSync(join(seatRoot, "package.json"), "utf8"));
    check("installed seat helper matches the installed CLI version", seatManifest.name === "@cotal-ai/seat"
      && seatManifest.version === JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")).version);
    const { processStartTime } = await import(pathToFileURL(join(seatRoot, "dist", "index.js")).href);
    const beforeBirth = processStartTime(second.pid);
    check("restart pins the old daemon's kernel birth", typeof beforeBirth === "string" && beforeBirth.length > 0);
    const sourceBefore = readFileSync(plan.unitPath);
    const receiptBefore = readFileSync(receipt);
    const script = `process.argv=[process.execPath,${JSON.stringify(cli)}]; process.execArgv=[]; const {restartInstalled}=await import(${JSON.stringify(installedImport("install.js"))}); const {daemonPathsFor}=await import(${JSON.stringify(installedImport("endpoint.js"))}); await restartInstalled(daemonPathsFor(${JSON.stringify(home)}),${JSON.stringify(home)});`;
    const restarted = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 240_000, maxBuffer: 256 * 1024, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    report.calls.push({ verb: "restartInstalled", exit: restarted.status, signal: restarted.signal, stderr: (restarted.stderr ?? "").slice(0, 4096) });
    if (restarted.error || restarted.signal || restarted.status === null) uncertain = true;
    check("shipped installed restart completes", restarted.status === 0 && !restarted.error && !restarted.signal);
    const replacement = (await statusUntil(true)).body.result;
    const afterBirth = processStartTime(replacement.pid);
    check("restart replaces the old kernel lifetime", typeof afterBirth === "string"
      && (replacement.pid !== second.pid || afterBirth !== beforeBirth) && processStartTime(second.pid) !== beforeBirth);
    check("restart retains the exact task source and receipt", readFileSync(plan.unitPath).equals(sourceBefore) && readFileSync(receipt).equals(receiptBefore));
  }
  {
    // Nothing here starts the daemon again: only the OS's own supervisor may bring it back.
    const killed = (await statusUntil(true)).body.result;
    process.kill(killed.pid, "SIGKILL");
    const killedAt = Date.now();
    let revived;
    while (Date.now() - killedAt < 100_000) {
      const r = call("status");
      if (r.exit === 0 && r.body.result?.state === "ready" && r.body.result.pid !== killed.pid) { revived = r.body.result; break; }
      await delay(1000);
    }
    report.revivedAfterMs = revived ? Date.now() - killedAt : null;
    check("the service manager starts a killed daemon again by itself", revived !== undefined);
  }
  if (process.platform === "linux") {
    rmSync(home, { recursive: true });
    const missingStatus = call("status");
    check("status still refuses a missing explicit home", missingStatus.exit === 2 && missingStatus.body.error?.code === "TARGET_NOT_FOUND" && !existsSync(home));
    check("lost-home uninstall preview verifies ownership without recreating state", ok("uninstall", "--dry-run").state === "would-remove" && !existsSync(home));
    uninstallAttempted = true;
    check("an unchanged Linux service can be removed after its daemon home is lost", ok("uninstall", "--yes").state === "removed");
    await verifyRemoved();
    clean = false;
    uninstallAttempted = false;
    ok("install");
    const incumbent = (await statusUntil(true)).body.result;
    const invocation = spawnSync("systemctl", ["--user", "show", plan.unit, "--property=InvocationID", "--value"], { encoding: "utf8" });
    const reload = spawnSync("systemctl", ["--user", "daemon-reload"], { encoding: "utf8" });
    check("reload leaves the isolated service running", invocation.status === 0 && /^[a-f0-9]{32}$/.test(invocation.stdout.trim()) && reload.status === 0
      && (await statusUntil(true)).body.result.pid === incumbent.pid);
    rmSync(home, { recursive: true });
    check("lost-home install preview verifies ownership without recreating state", ok("install", "--dry-run").recovered === true && !existsSync(home));
    check("install restores the receipt of an unchanged surviving Linux service", ok("install").recovered === true && existsSync(receipt));
    const restored = (await statusUntil(true)).body.result;
    check("lost-home recovery preserves the running daemon", restored.pid === incumbent.pid && restored.startedAt === incumbent.startedAt);
    const after = spawnSync("systemctl", ["--user", "show", plan.unit, "--property=InvocationID", "--value"], { encoding: "utf8" });
    check("post-reload recovery keeps the native invocation", after.status === 0 && after.stdout === invocation.stdout);
  }
  await checkDesktopControls();
  uninstallAttempted = true;
  const removed = desktop({ op: "remove-service", confirm: true, agents: [] });
  check("confirmed Settings Remove removes the planned service", removed.state === "removed" && removed.unit === plan.unit);
  await verifyRemoved();
  if (process.platform === "win32") {
    // End only the just-installed, receipt-verified direct-Node task. This models a
    // daemon already ended by the operator without signalling a PID or foreign task.
    clean = false;
    uninstallAttempted = false;
    ok("install");
    await statusUntil(true);
    ok("uninstall", "--dry-run");
    // Its trigger fires every minute, so an enabled task could start the daemon again before its registration is gone.
    const disabled = spawnSync(join(process.env.SystemRoot, "System32", "schtasks.exe"), ["/Change", "/TN", plan.unit, "/DISABLE"], {
      encoding: "utf8", timeout: 30_000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    });
    check("owned installed task can be disabled before uninstall", disabled.status === 0 && !disabled.error && !disabled.signal);
    const ended = spawnSync(join(process.env.SystemRoot, "System32", "schtasks.exe"), ["/End", "/TN", plan.unit], {
      encoding: "utf8", timeout: 30_000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    });
    check("owned installed task can be ended before uninstall", ended.status === 0 && !ended.error && !ended.signal);
    await statusUntil(false);
    const receiptBefore = readFileSync(receipt);
    const sourceBefore = readFileSync(plan.unitPath);
    const { scheduledTaskService } = await import(installedImport("install-win32.js"));
    const { nativeRun } = await import(installedImport("install-native-run.js"));
    const inspect = () => scheduledTaskService(nativeRun).inspect(JSON.parse(receiptBefore));
    const deleted = spawnSync(join(process.env.SystemRoot, "System32", "schtasks.exe"), ["/Delete", "/TN", plan.unit, "/F"], {
      encoding: "utf8", timeout: 30_000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    });
    check("owned stopped task registration can be removed independently", deleted.status === 0 && !deleted.error && !deleted.signal);
    check("lost task registration leaves the record and definition intact", readFileSync(receipt).equals(receiptBefore) && readFileSync(plan.unitPath).equals(sourceBefore));
    check("native read confirms the registration absent", inspect().present === false);
    const { instrumented } = recordDesktopBridge();
    const stopped = instrumented({ op: "status" });
    check("desktop still reports the recorded service stopped", stopped.ok === false && stopped.error?.code === "NOT_RUNNING" && stopped.error.detail?.installed === true);
    check("status leaves the stopped service's registration absent", inspect().present === false);
    writeFileSync(plan.unitPath, Buffer.concat([sourceBefore, Buffer.from([0, 0])]));
    try {
      const changed = instrumented({ op: "start" });
      check("changed task definition refuses before registration", changed.ok === false && changed.error?.code === "CONFLICT" && !changed.launches.includes('"program":"schtasks.exe"'));
    } finally { writeFileSync(plan.unitPath, sourceBefore); }
    check("changed definition refusal leaves registration absent", inspect().present === false);
    const unreadable = recordDesktopBridge("read").instrumented({ op: "start" });
    check("unreadable task registration refuses before registration", unreadable.ok === false && unreadable.error?.code === "TARGET_UNAVAILABLE" && !unreadable.launches.includes('"program":"schtasks.exe"'));
    check("unreadable registration refusal leaves registration absent", inspect().present === false);
    const deniedBridge = recordDesktopBridge("create");
    const deniedStart = deniedBridge.instrumented({ op: "start" });
    const deniedCli = callWithEnv(deniedBridge.options.env, "start");
    const deniedPlan = desktop({ op: "repair-plan" });
    const deniedRepair = deniedBridge.instrumented({ op: "repair-apply", digest: deniedPlan.digest, consent: ["start-stopped"] });
    const deniedStep = deniedRepair.result?.steps?.find(step => step.step === "service-running");
    check("refused registration retains the unchanged receipt and absent task", inspect().present === false && readFileSync(receipt).equals(receiptBefore) && readFileSync(plan.unitPath).equals(sourceBefore));
    const falseAutostart = "Automatic start is on, and it could not be turned off";
    const refusedRead = recordDesktopBridge("create-read").instrumented({ op: "start" });
    check("create refusal with unreadable follow-up remains unknown", refusedRead.ok === false && refusedRead.error?.code === "OPERATION_UNKNOWN" && inspect().present === false);
    for (const fault of ["create-present", "run"]) {
      const refused = recordDesktopBridge(fault).instrumented({ op: "start" });
      const task = inspect();
      check(`${fault}: unconfirmed start leaves the registered task disabled`, refused.ok === false && refused.error?.code === "OPERATION_UNKNOWN" && task.present && task.enabled === false);
      await statusUntil(false);
      const removal = spawnSync(join(process.env.SystemRoot, "System32", "schtasks.exe"), ["/Delete", "/TN", plan.unit, "/F"], {
        encoding: "utf8", timeout: 30_000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
      });
      check(`${fault}: remove the disabled fixture registration`, removal.status === 0 && !removal.error && !removal.signal);
    }
    check(`confirmed create refusal has a distinct reason (got ${deniedStart.error?.code}/${deniedStart.error?.native?.code})`, deniedStart.ok === false && deniedStart.error?.native?.code === "TASK_REGISTRATION_REFUSED" && deniedStart.error.code !== "OPERATION_UNKNOWN", true);
    check("CLI refusal does not claim automatic start is on for the absent task", deniedCli.exit === 2 && !deniedCli.body.error?.message?.includes(falseAutostart), true);
    check("Repair refusal does not claim automatic start is on for the absent task", !!deniedStep?.failed && !deniedStep.detail?.includes(falseAutostart), true);
    const start = recordDesktopBridge().instrumented({ op: "start" });
    check(`desktop starts the service with a missing task (got ${start.error?.code})`, start.ok === true && start.result?.state === "start-requested");
    await statusUntil(true);
    const restored = inspect();
    check("restored task is enabled with one instance", restored.present && restored.enabled === true && restored.instances === 1);
    check("registration recovery preserves the exact record and definition", readFileSync(receipt).equals(receiptBefore) && readFileSync(plan.unitPath).equals(sourceBefore));
    for (const entry of ["repair", "cli"]) {
      desktop({ op: "stop", confirm: true, agents: [] });
      await statusUntil(false);
      ok("uninstall", "--dry-run");
      const removedTask = spawnSync(join(process.env.SystemRoot, "System32", "schtasks.exe"), ["/Delete", "/TN", plan.unit, "/F"], {
        encoding: "utf8", timeout: 30_000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
      });
      check(`${entry}: owned stopped registration removed`, removedTask.status === 0 && !removedTask.error && !removedTask.signal);
      if (entry === "repair") {
        const repair = desktop({ op: "repair-plan" });
        check("Repair asks consent to start the recorded service", repair.steps.some(step => step.step === "service-running" && step.outcome === "fix" && step.consent === "start-stopped"));
        const applied = desktop({ op: "repair-apply", digest: repair.digest, consent: ["start-stopped"] });
        check("Repair starts the service with a missing task", !!applied.steps.find(step => step.step === "service-running")?.changed);
      } else ok("start");
      await statusUntil(true);
      const restored = inspect();
      check(`${entry}: restored task is enabled with one instance`, restored.present && restored.enabled === true && restored.instances === 1);
      check(`${entry}: recovery retains the record and definition`, readFileSync(receipt).equals(receiptBefore) && readFileSync(plan.unitPath).equals(sourceBefore));
    }
    const running = (await statusUntil(true)).body.result;
    ok("uninstall", "--dry-run");
    const lostRunning = spawnSync(join(process.env.SystemRoot, "System32", "schtasks.exe"), ["/Delete", "/TN", plan.unit, "/F"], {
      encoding: "utf8", timeout: 30_000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    });
    check("owned running task registration removed", lostRunning.status === 0 && !lostRunning.error && !lostRunning.signal);
    const afterDelete = (await statusUntil(true)).body.result;
    check("removing the registration leaves the service running", afterDelete.pid === running.pid && afterDelete.startedAt === running.startedAt);
    const runningBridge = recordDesktopBridge();
    const runningStatus = runningBridge.instrumented({ op: "status" });
    check("status of running service launches nothing", runningStatus.ok === true && runningStatus.launches === "recording");
    check("status leaves the running service's registration absent", inspect().present === false);
    const repairWhileRunning = desktop({ op: "repair-plan" });
    check("Repair sees the background service running", repairWhileRunning.steps.some(step => step.step === "service-running" && step.outcome === "ok"));
    desktop({ op: "repair-apply", digest: repairWhileRunning.digest, consent: [] });
    check("Repair leaves the running service's registration absent", inspect().present === false);
    const restartScript = `process.argv=[process.execPath,${JSON.stringify(cli)}]; process.execArgv=[]; const {restartInstalled}=await import(${JSON.stringify(installedImport("install.js"))}); const {daemonPathsFor}=await import(${JSON.stringify(installedImport("endpoint.js"))}); await restartInstalled(daemonPathsFor(${JSON.stringify(home)}),${JSON.stringify(home)});`;
    const refusedRestart = spawnSync(process.execPath, ["--input-type=module", "-e", restartScript], { encoding: "utf8", timeout: 240_000, maxBuffer: 256 * 1024, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    check("automatic restart refuses the missing registration", refusedRestart.status === 1 && !refusedRestart.error && !refusedRestart.signal && refusedRestart.stderr.includes("the owned scheduled task is absent or disabled"));
    check("automatic restart leaves the registration absent", inspect().present === false);
    const afterRestart = (await statusUntil(true)).body.result;
    check("automatic restart leaves the same daemon running", afterRestart.pid === running.pid && afterRestart.startedAt === running.startedAt);
    const runningStart = runningBridge.instrumented({ op: "start" });
    const afterStart = (await statusUntil(true)).body.result;
    check("Start leaves the running service and missing registration alone", runningStart.ok === true && afterStart.pid === running.pid && afterStart.startedAt === running.startedAt && !runningStart.launches.includes('"program":"schtasks.exe"'));
    check("running Start leaves the native registration absent", inspect().present === false);
    uninstallAttempted = true;
    check("uninstall removes the service with missing registration", ok("uninstall", "--yes").state === "removed");
    await verifyRemoved();
    clean = false;
    uninstallAttempted = false;
    ok("install");
    await statusUntil(true);
    desktop({ op: "stop", confirm: true, agents: [] });
    await statusUntil(false);
    uninstallAttempted = true;
    check("installed stopped daemon uninstall succeeds", ok("uninstall", "--yes").state === "removed");
    await verifyRemoved();
    const delayed = spawnSync(process.execPath, [join(dirname(cli), "daemon-native.js"), "daemon", "serve", "--daemon-home", home], {
      encoding: "utf8", timeout: 30_000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    });
    check("delayed native child after uninstall refuses", delayed.status !== null && delayed.status !== 0 && !delayed.error && !delayed.signal);
    await statusUntil(false);
    check("delayed native child published no endpoint or receipt", !existsSync(receipt));
  }
} catch (error) {
  report.failure = error.message;
  process.exitCode = 1;
  if (process.platform === "win32" && installAttempted && plan) {
    // Filter before logging: /V also prints the task's process arguments and user environment.
    const task = spawnSync(join(process.env.SystemRoot, "System32", "schtasks.exe"),
      ["/Query", "/TN", plan.unit, "/V", "/FO", "LIST"], {
        encoding: "utf8", timeout: 10_000, maxBuffer: 64 * 1024, windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    report.scheduledTask = { exit: task.status, signal: task.signal,
      summary: (task.stdout ?? "").split(/\r?\n/).filter(line => /^\s*(Status|Last Result|Last Run Time)\s*:/.test(line)),
      log: join(paths.state, "daemon.log") };
  }
  if (process.platform === "darwin" && installAttempted && existsSync(receipt)) {
    try {
      const { darwinLaunchdJob } = await import("@cotal-ai/seat");
      const observed = darwinLaunchdJob(plan.unit);
      const plist = spawnSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", plan.unitPath], {
        encoding: "utf8", timeout: 10_000, maxBuffer: 256 * 1024, stdio: ["ignore", "pipe", "pipe"],
      });
      assert.equal(plist.status, 0, "read the owned plist as data");
      const expected = JSON.parse(plist.stdout);
      // Presence/equality only: native process arguments never enter logs or artifacts.
      report.launchd = { state: observed.state };
      if (observed.state === "loaded") {
        const job = observed.job;
        Object.assign(report.launchd, {
          labelMatches: job.label === expected.Label,
          programPresent: typeof job.program === "string",
          programMatches: job.program === expected.ProgramArguments?.[0],
          argumentsPresent: Array.isArray(job.programArguments),
          argumentsMatch: JSON.stringify(job.programArguments) === JSON.stringify(expected.ProgramArguments),
          workingDirectoryPresent: typeof job.workingDirectory === "string",
          workingDirectoryMatches: job.workingDirectory === expected.WorkingDirectory,
        });
      }
    } catch { report.launchd = { diagnostic: "unavailable" }; }
  }
} finally {
  if (installAttempted && !clean) {
    report.cleanup = "retained";
    // One native, receipt-guarded cleanup attempt after a completed failed install/start. Never
    // repeat an unknown mutation or bypass a refused uninstall with OS commands.
    if (!uncertain && !uninstallAttempted && existsSync(receipt)) {
      try {
        uninstallAttempted = true;
        ok("uninstall", "--yes");
        await verifyRemoved();
      } catch (error) { report.cleanupFailure = error.message; }
    }
  }
  if (!installAttempted || clean) {
    if (clean && paths.dir) rmSync(paths.dir, { recursive: true, force: true });
    rmSync(root, { recursive: true });
  } else report.retainedHome = home;
  report.outcome = process.exitCode ? "failed" : "passed";
  report.passed = report.checks.filter(c => c.passed).length;
  report.failed = report.checks.filter(c => !c.passed).length;
  writeFileSync(join(process.env.RUNNER_TEMP, "daemon-service-result.json"), JSON.stringify(report, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  console.log(JSON.stringify(report));
}
