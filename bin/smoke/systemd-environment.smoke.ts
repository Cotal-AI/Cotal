import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { linuxDaemonWorkerHost, linuxManagerHost } from "../daemon/manager-host-linux.js";
import { systemdEnvironmentProperties } from "../daemon/systemd-environment.js";

assert.equal(process.platform, "linux");
assert.ok(process.argv.includes("--real-systemd"));
process.umask(0o022);
const root = mkdtempSync(join(tmpdir(), "unit-env-"));
const folder = join(root, "env [private] %");
const tools = join(root, "bin");
const unit = `cotal-daemon-worker-${randomBytes(6).toString("hex")}-${randomBytes(8).toString("hex")}.service`;
const owner = `cotal-environment-smoke-${process.pid}.service`;
const argvFile = join(root, "argv.json");
const stderrFile = join(root, "stderr.txt");
const seenFile = join(root, "seen.json");
const child = join(root, "child.cjs");
const signalFile = join(root, "signal.txt");
const variables = { COTAL_TEST_TEXT: "  space ' \" \\ $HOME %n café\nnext\tline  ", COTAL_TEST_EMPTY: "", HTTPS_PROXY: "https://proxy:synthetic-password@example.invalid", COTAL_TEST_DOLLAR: "$${HOME}\\q" };
const systemctl = (...args: string[]) => execFileSync("/usr/bin/systemctl", ["--user", ...args], { encoding: "utf8", timeout: 20_000 });

async function readChild(): Promise<Record<string, string>> {
  const deadline = Date.now() + 30_000;
  while (!existsSync(seenFile)) { assert.ok(Date.now() < deadline, "worker did not publish its environment"); await pause(100); }
  return JSON.parse(readFileSync(seenFile, "utf8"));
}

function assertPrivateLaunch(unit: string, directory: string): void {
  const argv = JSON.parse(readFileSync(argvFile, "utf8")) as string[];
  assert.ok(!argv.some(arg => arg.startsWith("--setenv")));
  const journal = execFileSync("journalctl", ["--user", "--unit", unit, "--no-pager", "-o", "cat"], { encoding: "utf8", timeout: 20_000 });
  for (const value of Object.values(variables).filter(Boolean)) {
    assert.ok(!argv.some(arg => arg.includes(value)));
    assert.ok(!journal.includes(value) && !readFileSync(stderrFile, "utf8").includes(value));
  }
  assert.equal(statSync(directory).mode & 0o777, 0o700);
  assert.equal(statSync(join(directory, `${unit}.env`)).mode & 0o777, 0o600);
}

const originalPath = process.env.PATH;
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_")));
try {
  mkdirSync(tools);
  writeFileSync(join(tools, "systemd-run"), `#!${process.execPath}\nconst fs = require('node:fs');\nfs.writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2)), { mode: 0o600 });\nconst result = require('node:child_process').spawnSync('/usr/bin/systemd-run', process.argv.slice(2), { encoding: 'utf8' });\nfs.writeFileSync(${JSON.stringify(stderrFile)}, result.stderr ?? '', { mode: 0o600 });\nprocess.stderr.write(result.stderr ?? '');\nprocess.stdout.write(result.stdout ?? '');\nprocess.exit(result.status ?? 1);\n`, { mode: 0o700 });
  writeFileSync(child, `const fs = require('node:fs');\nif (process.argv.includes('--supervised-linux-manager')) process.once('SIGTERM', () => fs.writeFileSync(${JSON.stringify(signalFile)}, 'SIGTERM'));\nfs.writeFileSync(${JSON.stringify(seenFile)}, JSON.stringify(Object.fromEntries(${JSON.stringify(Object.keys(variables))}.map(key => [key, process.env[key]]))), { mode: 0o600 });\nsetInterval(() => {}, 1000);\n`);
  execFileSync("/usr/bin/systemd-run", ["--user", "--quiet", "--collect", `--unit=${owner}`, "--", "/usr/bin/sleep", "300"]);
  process.env.PATH = `${tools}:${originalPath}`;
  const stale = `cotal-daemon-worker-${randomBytes(6).toString("hex")}-${randomBytes(8).toString("hex")}.service`;
  systemdEnvironmentProperties(folder, stale, variables);
  systemdEnvironmentProperties(folder, unit, { COTAL_TEST_TEXT: "old value" });
  const foreign = join(folder, "cotal-foreign.service.env");
  symlinkSync(child, foreign);
  const childEnv = { ...cleanEnv, PATH: process.env.PATH, ...variables };
  await linuxDaemonWorkerHost.launch(unit, owner, { node: process.execPath, args: [child], root, env: childEnv }, folder);
  assert.ok(!existsSync(join(folder, `${stale}.env`)));
  assert.ok(existsSync(foreign));
  assert.deepEqual(await readChild(), variables);
  const file = join(folder, `${unit}.env`);
  assertPrivateLaunch(unit, folder);
  console.log("PASS exact worker environment, private file, no values in argv");
  rmSync(seenFile);
  systemctl("kill", "--kill-who=main", "--signal=SIGKILL", unit);
  assert.deepEqual(await readChild(), variables);
  assert.ok(existsSync(file));
  console.log("PASS automatic worker restart reloads its environment");
  await linuxDaemonWorkerHost.stop(unit, folder);
  assert.ok(!existsSync(file));
  console.log("PASS stopped worker environment retired");
  const managerFolder = join(root, "unit-environment");
  const managerUnit = `cotal-manager-${randomBytes(12).toString("hex")}.service`;
  const where = { unit: managerUnit, file: join(root, "manager-unit.json"), identity: join(root, "manager.pid"), socket: join(root, "manager.sock") };
  const ticket = { v: 1 as const, nonce: randomBytes(32).toString("hex"), version: "test" };
  const id = { pid: 1, birth: "unused", launch: "unused" };
  const managerLaunch = { node: process.execPath, args: [child], root, env: childEnv };
  try {
    rmSync(seenFile);
    await linuxManagerHost.launch(where, managerLaunch, ticket);
    assert.deepEqual(await readChild(), variables);
    assertPrivateLaunch(managerUnit, managerFolder);
    await linuxManagerHost.signal(where, "SIGTERM", id, "unused", ticket);
    const signalDeadline = Date.now() + 30_000;
    while (!existsSync(signalFile)) { assert.ok(Date.now() < signalDeadline, "Manager did not receive SIGTERM"); await pause(100); }
    assert.equal(readFileSync(signalFile, "utf8"), "SIGTERM");
    console.log("PASS Manager receives native signal");
    await linuxManagerHost.stop(where, id, "unused", ticket);
    assert.ok(!existsSync(join(managerFolder, `${managerUnit}.env`)));
    systemdEnvironmentProperties(managerFolder, managerUnit, variables);
    await linuxManagerHost.reap(where, ticket);
    assert.ok(!existsSync(join(managerFolder, `${managerUnit}.env`)));
    console.log("PASS Manager environment, private argv, stop and reap cleanup");
    for (const [diagnostic, expected] of [
      ["Failed to start transient service unit: Invalid environment block", /Invalid environment block/],
      ["Failed to connect to bus: No medium found", /Linux hosted Managers require systemd-run and a running systemd user manager/],
    ] as const) {
      writeFileSync(join(tools, "systemd-run"), `#!/bin/sh\nprintf '%s\\n' '${diagnostic}' >&2\nexit 1\n`, { mode: 0o700 });
      await assert.rejects(linuxManagerHost.launch(where, managerLaunch, ticket), expected);
      assert.ok(!existsSync(join(managerFolder, `${managerUnit}.env`)));
    }
    symlinkSync("/usr/bin/systemctl", join(tools, "systemctl"));
    process.env.PATH = tools;
    rmSync(join(tools, "systemd-run"));
    await assert.rejects(linuxManagerHost.launch(where, { ...managerLaunch, env: { ...managerLaunch.env, PATH: tools } }, ticket), /Linux hosted Managers require systemd-run and a running systemd user manager/);
    process.env.PATH = `${tools}:${originalPath}`;
    console.log("PASS Manager native refusal, unavailable manager and missing runner diagnostics");
  } finally { try { systemctl("stop", managerUnit); } catch {} }
} finally {
  process.env.PATH = originalPath;
  try { systemctl("stop", unit); } catch {}
  systemctl("stop", owner);
  rmSync(root, { recursive: true, force: true });
}
