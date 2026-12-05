import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { cleanLinuxUpdate, linuxUpdateReceipt, linuxUpdateUnresolved, startLinuxUpdate } from "../daemon/update-linux.js";
import { updateActivationBlocked } from "@cotal-ai/workspace";

assert.equal(process.platform, "linux");
assert.ok(process.argv.includes("--real-systemd"), "pass --real-systemd in a disposable account with a systemd user manager");
const home = mkdtempSync(join(tmpdir(), "autoupd-linux-timeout-"));
process.env.COTAL_HOME = home;
const journal = join(home, "update-recovery.json"), attempt = join(home, "update-attempt.json");
const marker = join(home, "descendants.json"), fixture = join(home, "updater.cjs");
const capture = (pid: number) => readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").at(-1)!.split(" ")[19];
const group = (pid: number) => readFileSync(`/proc/${pid}/cgroup`, "utf8").trim();
const ctl = (...args: string[]) => execFileSync("systemctl", ["--user", ...args], { encoding: "utf8", timeout: 8000 }).trim();
const root = (name: string) => join(home, name);
const unit = () => `cotal-update-${JSON.parse(readFileSync(linuxUpdateReceipt(), "utf8")).id}.service`;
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
  startLinuxUpdate(process.execPath, fixture, preflight.version, 0, false, 3000);
  ownedUnit = unit();
  const pids: number[] = await until(() => existsSync(marker) ? JSON.parse(readFileSync(marker, "utf8")) : undefined);
  const updaterGroup = group(pids[0]!);
  assert.ok(updaterGroup.endsWith(`/${ownedUnit}`));
  assert.ok(pids.every(pid => group(pid) === updaterGroup));
  assert.notEqual(group(sentinel.pid!), updaterGroup);
  assert.equal(updateActivationBlocked(), true);
  const saved = readFileSync(journal, "utf8");
  // A temporary loss of the user bus cannot authorize recovery or say the updater stopped.
  const actualRuntime = process.env.XDG_RUNTIME_DIR, actualBus = process.env.DBUS_SESSION_BUS_ADDRESS;
  try {
    process.env.XDG_RUNTIME_DIR = home;
    process.env.DBUS_SESSION_BUS_ADDRESS = `unix:path=${root("unavailable-bus")}`;
    assert.throws(cleanLinuxUpdate);
    assert.ok(existsSync(linuxUpdateReceipt()));
    assert.equal(updateActivationBlocked(), true);
    assert.equal(readFileSync(journal, "utf8"), saved);
    assert.match(linuxUpdateUnresolved, /Run `cotal update --self`/);
  } finally {
    if (actualRuntime === undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR = actualRuntime;
    if (actualBus === undefined) delete process.env.DBUS_SESSION_BUS_ADDRESS; else process.env.DBUS_SESSION_BUS_ADDRESS = actualBus;
  }
  await until(() => ctl("show", "-p", "SubState", "--value", ownedUnit!) === "failed" ? true : undefined);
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
  console.log(JSON.stringify({ outcome, pids, updaterGroup, sentinel: sentinel.pid, journalPreserved: true, unavailableBusStayedFenced: true }));
} finally {
  if (ownedUnit && existsSync(linuxUpdateReceipt())) {
    ctl("stop", ownedUnit);
    try { ctl("reset-failed", ownedUnit); } catch { /* unit already unloaded */ }
  }
  sentinel.kill();
  rmSync(home, { recursive: true, force: true });
}
