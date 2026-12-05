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
writeFileSync(${JSON.stringify(journal)}, ${JSON.stringify(JSON.stringify(unfinished))}, {mode: 0o600});
spawn(process.execPath, [${JSON.stringify(child)}], {detached: true, stdio: 'ignore'});
setInterval(() => {}, 1000);`);
  const birth = capture(sentinel.pid!);
  startLinuxUpdate(process.execPath, fixture, preflight.version, 0, false, 20_000);
  ownedUnit = unit();
  const pids: number[] = await until(() => existsSync(marker) ? JSON.parse(readFileSync(marker, "utf8")) : undefined);
  const updaterGroup = group(pids[0]!);
  assert.ok(updaterGroup.endsWith(`/${ownedUnit}`));
  assert.ok(pids.every(pid => group(pid) === updaterGroup));
  assert.notEqual(group(sentinel.pid!), updaterGroup);
  assert.equal(updateActivationBlocked(), true);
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
  assert.equal(JSON.parse(readFileSync(attempt, "utf8")).failures, 1);
  writeFileSync(attempt, JSON.stringify(preflight));
  rmSync(marker);
  startLinuxUpdate(process.execPath, fixture, preflight.version, 0, false, 20_000);
  ownedUnit = unit();
  await until(() => existsSync(marker) ? true : undefined);
  const nativeTools = root("native");
  mkdirSync(nativeTools);
  const systemctl = execFileSync("which", ["systemctl"], { encoding: "utf8" }).trim();
  writeFileSync(join(nativeTools, "systemctl"), `#!/bin/sh
${JSON.stringify(systemctl)} "$@" | sed 's/^KillSignal=9$/KillSignal=15/'
`, { mode: 0o700 });
  const path = process.env.PATH;
  try {
    process.env.PATH = `${nativeTools}:${path}`;
    const refused = manualUpdate();
    assert.equal(refused.status, 2, refused.stdout || refused.stderr);
    assert.ok((refused.stdout + refused.stderr).includes(`systemctl --user stop ${ownedUnit}`));
    assert.equal(updateActivationBlocked(), true);
  } finally { process.env.PATH = path; }
  ctl("stop", ownedUnit);
  try { ctl("reset-failed", ownedUnit); } catch { /* systemd already unloaded the stopped unit */ }
  await until(() => {
    try { return ctl("show", "-p", "LoadState", "--value", ownedUnit!) === "not-found" ? true : undefined; }
    catch (error) { return (error as { status?: number; stdout?: string }).status === 4 ? true : undefined; }
  });
  const resumed = manualUpdate();
  assert.ok(!(resumed.stdout + resumed.stderr).includes("Automatic update custody unresolved"), "the named command reaches normal update checks after the unit is gone");
  assert.equal(cleanLinuxUpdate(), "absent");
  const interrupted = JSON.parse(readFileSync(attempt, "utf8"));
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
    assert.equal(cleanLinuxUpdate(), "settled");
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
  console.log(JSON.stringify({ outcome, interrupted, pids, updaterGroup, sentinel: sentinel.pid, journalPreserved: true, unavailableBusStayedFenced: true, mainExitDrained: true, delayedStopObserved: existsSync(delayedStop) }));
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
