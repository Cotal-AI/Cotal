import "@cotal-ai/smoke-kit";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { cleanLinuxUpdate, linuxUpdateReceipt, recheckLinuxUpdate, startLinuxUpdate } from "../daemon/update-linux.js";
import { updateActivationBlocked } from "@cotal-ai/workspace";

assert.equal(process.platform, "linux");
assert.ok(process.argv.includes("--real-systemd"), "pass --real-systemd in a disposable account with a systemd user manager");
const home = mkdtempSync(join(tmpdir(), "autoupd-linux-timeout-"));
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
process.env.COTAL_HOME = home;
process.env.COTAL_SKIP_CONNECTOR_SEED = "1";
process.env.COTAL_NO_UPDATE_CHECK = "1";
const journal = join(home, "update-recovery.json"), attempt = join(home, "update-attempt.json");
const marker = join(home, "descendants.json"), fixture = join(home, "updater.cjs");
const capture = (pid: number) => readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").at(-1)!.split(" ")[19];
const group = (pid: number) => readFileSync(`/proc/${pid}/cgroup`, "utf8").trim();
const ctl = (...args: string[]) => execFileSync("systemctl", ["--user", ...args], { encoding: "utf8", timeout: 8000 }).trim();
const root = (name: string) => join(home, name);
const unit = () => `cotal-update-${JSON.parse(readFileSync(linuxUpdateReceipt(), "utf8")).id}.service`;
const manualUpdate = () => spawnSync(process.execPath, ["bin/dist/cotal.js", "update", "--self", "--plain"], { encoding: "utf8", timeout: 20_000 });
async function until<T>(read: () => T | undefined, ms = 15_000): Promise<T> {
  const end = performance.now() + ms;
  do {
    const value = read();
    if (value !== undefined) return value;
    await delay(50);
  } while (performance.now() < end);
  throw new Error("updater test observation timed out");
}

const sentinel = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
let ownedUnit: string | undefined;
try {
  const child = root("npm.cjs");
  mkdirSync(root("snapshot"), { mode: 0o700 });
  const unfinished = { v: 1, previous: "1.0.0", target: "2.0.0", installed: "1.0.0", phase: "replacing", reason: "fixture replacement", recordedAt: new Date().toISOString(), snapshot: root("snapshot") };
  const preflight = { version: "2.0.0", failures: 0, deferred: "waiting for update preflight", result: "waiting for update preflight", next: 0 };
  writeFileSync(attempt, JSON.stringify(preflight), { mode: 0o600 });
  writeFileSync(child, `const {writeFileSync} = require('node:fs');
const {spawn} = require('node:child_process');
const npm = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {detached: true, stdio: 'ignore'});
writeFileSync(${JSON.stringify(marker)}, JSON.stringify([process.ppid, process.pid, npm.pid]));
setInterval(() => {}, 1000);`);
  writeFileSync(fixture, `const {writeFileSync} = require('node:fs');
const {spawn} = require('node:child_process');
if (process.env.npm_config_proxy !== 'https://fixture:fx6695-proxy-value@localhost') process.exit(23);
writeFileSync(${JSON.stringify(journal)}, ${JSON.stringify(JSON.stringify(unfinished))}, {mode: 0o600});
spawn(process.execPath, [${JSON.stringify(child)}], {detached: true, stdio: 'ignore'});
setInterval(() => {}, 1000);`);
  const birth = capture(sentinel.pid!);
  const nativeTools = root("native");
  mkdirSync(nativeTools);
  const systemdRun = execFileSync("which", ["systemd-run"], { encoding: "utf8" }).trim();
  const launchArgs = root("launch-args.json");
  writeFileSync(join(nativeTools, "systemd-run"), `#!${process.execPath}
const args = process.argv.slice(2);
require('node:fs').writeFileSync(${JSON.stringify(launchArgs)}, JSON.stringify(args));
process.exitCode = require('node:child_process').spawnSync(${JSON.stringify(systemdRun)}, args, {stdio:'inherit'}).status ?? 1;
`, { mode: 0o700 });
  const path = process.env.PATH;
  process.env.npm_config_proxy = "https://fixture:fx6695-proxy-value@localhost";
  try {
    process.env.PATH = `${nativeTools}:${path}`;
    startLinuxUpdate(process.execPath, fixture, preflight.version, 0, false, 20_000);
  } finally { process.env.PATH = path; }
  const argv = JSON.parse(readFileSync(launchArgs, "utf8")) as string[];
  assert.ok(argv.some(arg => arg.startsWith("EnvironmentFile=")));
  assert.ok(argv.every(arg => !arg.includes("fx6695-proxy-value") && !arg.startsWith("--setenv")));
  ownedUnit = unit();
  const pids: number[] = await until(() => existsSync(marker) ? JSON.parse(readFileSync(marker, "utf8")) : undefined);
  const updaterGroup = group(pids[0]!);
  assert.ok(updaterGroup.endsWith(`/${ownedUnit}`));
  assert.ok(pids.every(pid => group(pid) === updaterGroup));
  assert.notEqual(group(sentinel.pid!), updaterGroup);
  assert.equal(updateActivationBlocked(), true);
  const liveEnvironment = join(home, "update-linux-environment", `${ownedUnit}.env`);
  assert.throws(recheckLinuxUpdate, /automatic update is in progress.*runtime limit stops it by/);
  const pending = manualUpdate();
  assert.equal(pending.status, 2, pending.stdout || pending.stderr);
  assert.match(pending.stdout + pending.stderr, /automatic update is in progress.*runtime limit stops it by/);
  const saved = readFileSync(journal, "utf8");
  // A temporary loss of the user bus cannot authorize recovery or say the updater stopped.
  const actualRuntime = process.env.XDG_RUNTIME_DIR, actualBus = process.env.DBUS_SESSION_BUS_ADDRESS;
  try {
    process.env.XDG_RUNTIME_DIR = home;
    process.env.DBUS_SESSION_BUS_ADDRESS = `unix:path=${root("unavailable-bus")}`;
    assert.throws(recheckLinuxUpdate, /systemd user manager could not be queried.*Restore access.*cotal update --self/);
    const refused = manualUpdate();
    assert.equal(refused.status, 2, refused.stdout || refused.stderr);
    assert.match(refused.stdout + refused.stderr, /systemd user manager could not be queried.*Restore access/);
    assert.ok(existsSync(linuxUpdateReceipt()));
    assert.ok(existsSync(liveEnvironment), "uncertain custody keeps the native environment receipt");
    assert.equal(updateActivationBlocked(), true);
    assert.equal(readFileSync(journal, "utf8"), saved);
  } finally {
    if (actualRuntime === undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR = actualRuntime;
    if (actualBus === undefined) delete process.env.DBUS_SESSION_BUS_ADDRESS; else process.env.DBUS_SESSION_BUS_ADDRESS = actualBus;
  }
  await until(() => ctl("show", "-p", "SubState", "--value", ownedUnit!) === "failed" ? true : undefined, 25_000);
  assert.equal(cleanLinuxUpdate(), "settled");
  const outcome = JSON.parse(readFileSync(attempt, "utf8"));
  assert.equal(outcome.failures, 1);
  assert.equal(outcome.result, "Automatic update timed out; updater stopped");
  assert.ok(!existsSync(`/sys/fs/cgroup${updaterGroup.slice(3)}/cgroup.events`), "systemd removed the drained private cgroup");
  assert.equal(readFileSync(journal, "utf8"), saved);
  assert.equal(updateActivationBlocked(), true);
  assert.equal(capture(sentinel.pid!), birth);
  assert.equal(cleanLinuxUpdate(), "absent");
  assert.ok(!existsSync(join(home, "update-linux-environment", `${ownedUnit}.env`)));
  assert.equal(JSON.parse(readFileSync(attempt, "utf8")).failures, 1);
  writeFileSync(attempt, JSON.stringify(preflight));
  rmSync(marker);
  startLinuxUpdate(process.execPath, fixture, preflight.version, 0, false, 20_000);
  ownedUnit = unit();
  await until(() => existsSync(marker) ? true : undefined);
  const systemctl = execFileSync("which", ["systemctl"], { encoding: "utf8" }).trim();
  writeFileSync(join(nativeTools, "systemctl"), `#!/bin/sh
${JSON.stringify(systemctl)} "$@" | sed 's/^KillSignal=9$/KillSignal=15/'
`, { mode: 0o700 });
  try {
    process.env.PATH = `${nativeTools}:${path}`;
    const refused = manualUpdate();
    assert.equal(refused.status, 2, refused.stdout || refused.stderr);
    assert.ok((refused.stdout + refused.stderr).includes(`systemctl --user stop ${ownedUnit}`));
    assert.equal(updateActivationBlocked(), true);
  } finally { process.env.PATH = path; }
  const cgroupPreload = root("unreadable-cgroup.cjs");
  writeFileSync(cgroupPreload, `const fs = require('node:fs');
const read = fs.readFileSync;
fs.readFileSync = function (file, ...args) {
  if (typeof file === 'string' && file.endsWith(${JSON.stringify(`/${ownedUnit}/cgroup.events`)})) throw Object.assign(new Error('fixture access denied'), {code:'EACCES'});
  return read.call(this, file, ...args);
};
require('node:module').syncBuiltinESMExports();`);
  ctl("stop", ownedUnit);
  const cgroupDenied = spawnSync(process.execPath, ["--require", cgroupPreload, "bin/dist/cotal.js", "update", "--self", "--plain"], { encoding: "utf8", timeout: 20_000 });
  assert.equal(cgroupDenied.status, 2, cgroupDenied.stdout || cgroupDenied.stderr);
  assert.match(cgroupDenied.stdout + cgroupDenied.stderr, /updater cgroup could not be inspected.*then run `cotal update --self`/);
  assert.ok(existsSync(linuxUpdateReceipt()));
  try { ctl("reset-failed", ownedUnit); } catch { /* systemd already unloaded the stopped unit */ }
  await until(() => {
    try { return ctl("show", "-p", "LoadState", "--value", ownedUnit!) === "not-found" ? true : undefined; }
    catch (error) { return (error as { status?: number; stdout?: string }).status === 4 ? true : undefined; }
  });
  const resumed = manualUpdate();
  assert.ok(!(resumed.stdout + resumed.stderr).includes("Automatic update custody unresolved"), "the named command reaches normal update checks after the unit is gone");
  assert.equal(cleanLinuxUpdate(), "absent");
  const interrupted = JSON.parse(readFileSync(attempt, "utf8"));
  assert.ok(!existsSync(join(home, "update-linux-environment", `${ownedUnit}.env`)), "a separate CLI retired the vanished unit's environment");
  assert.equal(interrupted.result, "Automatic updater ended before completing");
  assert.equal(interrupted.failures, 1);
  assert.ok(interrupted.linuxInterrupted);
  assert.equal(readFileSync(journal, "utf8"), saved);
  assert.equal(capture(sentinel.pid!), birth);
  const mainExit = root("main-exit.cjs");
  const exitPermit = root("exit-permit");
  const delayedStop = root("delayed-stop");
  rmSync(marker);
  writeFileSync(mainExit, `const fs = require('node:fs');
const {spawn} = require('node:child_process');
const child = spawn(process.execPath, [${JSON.stringify(child)}], {detached: true, stdio: 'ignore'});
child.unref();
const wait = setInterval(() => { if (fs.existsSync(${JSON.stringify(exitPermit)})) clearInterval(wait); }, 25);`);
  startLinuxUpdate(process.execPath, mainExit, preflight.version, 1, false, 20_000);
  ownedUnit = unit();
  await until(() => existsSync(marker) ? true : undefined);
  const mainExitGroup = group(JSON.parse(readFileSync(marker, "utf8"))[0]);
  writeFileSync(exitPermit, "");
  await until(() => ctl("show", "-p", "SubState", "--value", ownedUnit!) === "exited" ? true : undefined);
  // Hold the real stop job briefly after acknowledging its submission, to exercise the settling window.
  writeFileSync(join(nativeTools, "systemctl"), `#!${process.execPath}
const { spawn, spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
const tool = ${JSON.stringify(systemctl)};
const marker = ${JSON.stringify(delayedStop)};
const fs = require('node:fs');
if (args.includes('stop') && args.includes(${JSON.stringify(ownedUnit)}) && !fs.existsSync(marker)) {
  fs.writeFileSync(marker, '');
  spawn('/bin/sh', ['-c', 'sleep 4; exec "$0" "$@"', tool, ...args], {stdio:'ignore', detached:true}).unref();
} else if (args.includes('show') && args.includes(${JSON.stringify(ownedUnit)}) && fs.existsSync(marker)) {
  const result = spawnSync(tool, args, {encoding:'utf8'});
  const elapsed = Date.now() - fs.statSync(marker).mtimeMs;
  const output = elapsed < 4000 ? result.stdout.replace(/^Job=.*$/m, 'Job=1234') : result.stdout;
  process.stdout.write(output);
  process.stderr.write(result.stderr);
  process.exitCode = result.status ?? 1;
} else process.exitCode = spawnSync(tool, args, {stdio:'inherit'}).status ?? 1;
`, { mode: 0o700 });
  try {
    process.env.PATH = `${nativeTools}:${path}`;
    const started = performance.now();
    const settle = spawn(process.execPath, ["--input-type=module", "-e", 'import { cleanLinuxUpdate } from "./bin/dist/daemon/update-linux.js"; console.log(cleanLinuxUpdate());'], { stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    settle.stdout.on("data", chunk => { output += chunk; });
    settle.stderr.on("data", chunk => { output += chunk; });
    const settled = new Promise<number | null>((resolve, reject) => { settle.once("error", reject); settle.once("close", resolve); });
    await until(() => existsSync(delayedStop) || !existsSync(linuxUpdateReceipt()) ? true : undefined);
    if (existsSync(delayedStop)) {
      const manual = manualUpdate();
      assert.equal(manual.error, undefined);
      assert.doesNotMatch(manual.stdout + manual.stderr, /automatic update handoff|timed out waiting|still checking automatic updater custody/i);
      assert.ok(!existsSync(linuxUpdateReceipt()), "manual recheck waited for the other process to finish settlement");
    }
    assert.equal(await settled, 0, output);
    assert.match(output, /settled/);
    if (existsSync(delayedStop)) assert.ok(performance.now() - started >= 4000, "a pending stop job extends settlement beyond the quiet bound");
  }
  catch (error) {
    const state = spawnSync("systemctl", ["--user", "show", "-p", "LoadState,ActiveState,SubState,MainPID,ControlGroup,Result,Job", ownedUnit], { encoding: "utf8", timeout: 8000 });
    const events = `/sys/fs/cgroup${mainExitGroup.slice(3)}/cgroup.events`;
    console.error("Updater observation after failed settlement:", { unit: ownedUnit, state: state.stdout.trim(), stderr: state.stderr.trim(), cgroup: existsSync(events) ? readFileSync(events, "utf8") : "absent" });
    throw error;
  } finally { process.env.PATH = path; }
  assert.ok(!existsSync(`/sys/fs/cgroup${mainExitGroup.slice(3)}/cgroup.events`), "main exit drains detached descendants without ExitType=cgroup");
  assert.equal(capture(sentinel.pid!), birth);
  const legacyView = root("legacy-cgroup.cjs");
  writeFileSync(legacyView, `const fs = require('node:fs');
const read = fs.readFileSync;
fs.readFileSync = function (file, ...args) {
  if (/^\\/proc\\/\\d+\\/cgroup$/.test(String(file))) return '7:cpu:/fixture-v1\\n';
  return read.call(this, file, ...args);
};
require('node:module').syncBuiltinESMExports();`);
  const legacy = spawnSync(process.execPath, ["--require", legacyView, "--input-type=module", "-e", 'import { startLinuxUpdate } from "./bin/dist/daemon/update-linux.js"; startLinuxUpdate(process.execPath, "/unused", "2.0.0", 0, false);'], { encoding: "utf8", timeout: 20_000 });
  assert.notEqual(legacy.status, 0);
  assert.match(legacy.stderr, /require a systemd user manager with unified cgroup v2.*`cotal update --self` manually/);
  assert.ok(!existsSync(linuxUpdateReceipt()), "unsupported custody refuses before launching any update work");
  rmSync(journal);
  const manualLegacy = spawnSync(process.execPath, ["--require", legacyView, "bin/dist/cotal.js", "update", "--self", "--plain"], {
    encoding: "utf8", timeout: 20_000, env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))), COTAL_HOME: home, COTAL_SKIP_CONNECTOR_SEED: "1", COTAL_NO_UPDATE_CHECK: "1", npm_config_registry: "http://127.0.0.1:1" },
  });
  assert.equal(manualLegacy.error, undefined);
  assert.doesNotMatch(manualLegacy.stdout + manualLegacy.stderr, /automatic updates require|automatic update custody unresolved/i);
  assert.match(manualLegacy.stdout + manualLegacy.stderr, /registry|npm|installed package closure/i, "manual update reached normal installation checks without a unified cgroup");
  console.log(JSON.stringify({ outcome, interrupted, pids, updaterGroup, sentinel: sentinel.pid, journalPreserved: true, unavailableBusStayedFenced: true, unreadableCgroupStayedFenced: true, mainExitDrained: true, manualWaitedForSettlement: existsSync(delayedStop) }));
} finally {
  if (ownedUnit && existsSync(linuxUpdateReceipt())) {
    try { ctl("stop", ownedUnit); } catch (error) {
      if ((error as { status?: number }).status !== 5) throw error;
    }
    try { ctl("reset-failed", ownedUnit); } catch { /* unit already unloaded */ }
  }
  sentinel.kill();
  rmSync(home, { recursive: true, force: true });
}
