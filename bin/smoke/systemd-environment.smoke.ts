import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { linuxDaemonWorkerHost } from "../daemon/manager-host-linux.js";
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
const seenFile = join(root, "seen.json");
const child = join(root, "child.cjs");
const variables = { COTAL_TEST_TEXT: "  space ' \" \\ $HOME %n café\nnext\tline  ", COTAL_TEST_EMPTY: "", HTTPS_PROXY: "https://proxy:synthetic-password@example.invalid", COTAL_TEST_DOLLAR: "$${HOME}\\q" };
const systemctl = (...args: string[]) => execFileSync("/usr/bin/systemctl", ["--user", ...args], { encoding: "utf8", timeout: 20_000 });

async function readChild(): Promise<Record<string, string>> {
  const deadline = Date.now() + 30_000;
  while (!existsSync(seenFile)) { assert.ok(Date.now() < deadline, "worker did not publish its environment"); await pause(100); }
  return JSON.parse(readFileSync(seenFile, "utf8"));
}

const originalPath = process.env.PATH;
try {
  mkdirSync(tools);
  writeFileSync(join(tools, "systemd-run"), `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2)), { mode: 0o600 });\nconst result = require('node:child_process').spawnSync('/usr/bin/systemd-run', process.argv.slice(2), { stdio: 'inherit' });\nprocess.exit(result.status ?? 1);\n`, { mode: 0o700 });
  writeFileSync(child, `const fs = require('node:fs');\nfs.writeFileSync(${JSON.stringify(seenFile)}, JSON.stringify(Object.fromEntries(${JSON.stringify(Object.keys(variables))}.map(key => [key, process.env[key]]))), { mode: 0o600 });\nsetInterval(() => {}, 1000);\n`);
  execFileSync("/usr/bin/systemd-run", ["--user", "--quiet", "--collect", `--unit=${owner}`, "--", "/usr/bin/sleep", "300"]);
  process.env.PATH = `${tools}:${originalPath}`;
  const stale = `cotal-daemon-worker-${randomBytes(6).toString("hex")}-${randomBytes(8).toString("hex")}.service`;
  systemdEnvironmentProperties(folder, stale, variables);
  await linuxDaemonWorkerHost.launch(unit, owner, { node: process.execPath, args: [child], root, env: { ...process.env, ...variables } }, folder);
  assert.ok(!existsSync(join(folder, `${stale}.env`)));
  assert.deepEqual(await readChild(), variables);
  const argv = JSON.parse(readFileSync(argvFile, "utf8")) as string[];
  assert.ok(!argv.some(arg => arg.startsWith("--setenv")));
  for (const value of Object.values(variables).filter(Boolean)) assert.ok(!argv.some(arg => arg.includes(value)));
  assert.equal(statSync(folder).mode & 0o777, 0o700);
  const file = join(folder, `${unit}.env`);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  console.log("PASS exact worker environment, private file, no values in argv");
  rmSync(seenFile);
  systemctl("kill", "--kill-whom=main", "--signal=SIGKILL", unit);
  assert.deepEqual(await readChild(), variables);
  assert.ok(existsSync(file));
  console.log("PASS automatic worker restart reloads its environment");
  await linuxDaemonWorkerHost.stop(unit, folder);
  assert.ok(!existsSync(file));
  console.log("PASS stopped worker environment retired");
} finally {
  process.env.PATH = originalPath;
  try { systemctl("stop", unit); } catch {}
  systemctl("stop", owner);
  rmSync(root, { recursive: true, force: true });
}
