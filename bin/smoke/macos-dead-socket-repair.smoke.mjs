import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { darwinLaunchdJob, darwinUserCacheDir, processStartTime } from "@cotal-ai/seat";

const [archive, evidence] = process.argv.slice(2);
assert(archive && evidence);
assert.equal(process.platform, "darwin");
assert.equal(process.env.RUNNER_ENVIRONMENT, "github-hosted");
const uid = process.getuid();
assert(uid > 0);
process.umask(0o022);
process.env.DO_NOT_TRACK = "1";
process.env.COTAL_TELEMETRY = "off";
const home = homedir();
const state = join(home, ".cotal", "daemon");
const lock = join(state, "daemon.lock");
const label = "ai.cotal.daemon";
const target = `gui/${uid}/${label}`;
const plist = join(home, "Library", "LaunchAgents", `${label}.plist`);
const socket = join(darwinUserCacheDir(), "cotal", "daemon.sock");
assert(!existsSync(dirname(state)) && !existsSync(plist) && !existsSync(socket), "requires a clean disposable account");
assert.equal(darwinLaunchdJob(label).state, "absent");
const root = mkdtempSync(join(realpathSync(process.env.RUNNER_TEMP), "dead-socket-"));
const prefix = join(root, "prefix");
const entry = join(prefix, "lib", "node_modules", "cotal-ai", "dist", "cotal.js");
const out = resolve(evidence);
mkdirSync(out, { recursive: true });
const env = { ...process.env, HOME: home, COTAL_HOME: dirname(state), PATH: `${join(prefix, "bin")}:${dirname(process.execPath)}:${process.env.PATH}` };
const calls = [];
function run(file, args, input, timeout = 90_000) {
  const result = spawnSync(file, args, { cwd: root, env, input, encoding: "utf8", timeout, maxBuffer: 2 ** 20 });
  calls.push({ file, args, status: result.status, signal: result.signal, stdout: result.stdout, stderr: result.stderr, error: result.error?.message });
  return result;
}
function ok(result) {
  assert.equal(result.status, 0, result.error?.message ?? `${result.stdout}\n${result.stderr}`);
  return result.stdout;
}
const launchctl = (...args) => run("/bin/launchctl", args);
const cli = (...args) => run(process.execPath, [entry, ...args]);
function app(request, timeout) {
  const text = ok(run(process.execPath, [entry, "daemon", "desktop"], `${JSON.stringify(request)}\n`, timeout));
  const frame = text.trim().split("\n").map(line => JSON.parse(line)).at(-1);
  assert.equal(frame?.event, "result", text);
  return frame;
}
function appResult(request, timeout) {
  const frame = app(request, timeout);
  assert.equal(frame.ok, true, JSON.stringify(frame));
  return frame.result;
}
async function until(read, accept, timeout = 20_000) {
  const deadline = Date.now() + timeout;
  do {
    const value = read();
    if (accept(value)) return value;
    await delay(100);
  } while (Date.now() < deadline);
  assert.fail("timed out waiting for LaunchAgent state");
}
function identity(path) {
  const file = lstatSync(path, { bigint: true });
  assert(file.isSocket() && file.uid === BigInt(uid), "expected an owned Unix socket");
  return [file.dev, file.ino];
}
const connection = path => new Promise(resolve => {
  const probe = createConnection(path);
  probe.once("connect", () => { probe.destroy(); resolve("answered"); });
  probe.once("error", error => resolve(error.code));
  probe.setTimeout(3000, () => { probe.destroy(); resolve("timeout"); });
});

try {
  ok(launchctl("print", `gui/${uid}`));
  for (const key of ["DO_NOT_TRACK", "COTAL_TELEMETRY"]) ok(launchctl("setenv", key, env[key]));
  ok(run("npm", ["install", "--global", "--prefix", prefix, "--ignore-scripts", "--no-audit", "--no-fund", resolve(archive)], undefined, 240_000));
  ok(cli("telemetry", "off", "--json"));
  ok(cli("ext", "seed"));
  writeFileSync(join(dirname(state), "update-settings.json"), JSON.stringify({ v: 1, auto: false, notify: false }), { mode: 0o600 });
  const { status } = appResult({ op: "install" }, 120_000);
  assert.equal(status.state, "ready");
  const installed = darwinLaunchdJob(label);
  assert.equal(installed.state, "loaded");
  assert.equal(installed.job.pid, status.pid, "app startup must be the real LaunchAgent");
  const birth = processStartTime(status.pid);
  assert(birth);
  const before = identity(socket);
  const record = readFileSync(lock, "utf8");
  assert.equal(JSON.parse(record).pid, status.pid);

  // Leave the installed definition and receipt intact. Suppress KeepAlive before killing its
  // verified PID, then unload the job and re-enable it without starting it. Repair does the start.
  ok(launchctl("disable", target));
  assert.equal(darwinLaunchdJob(label).job?.pid, status.pid);
  assert.equal(processStartTime(status.pid), birth);
  process.kill(status.pid, "SIGKILL");
  if (darwinLaunchdJob(label).state !== "absent") ok(launchctl("bootout", target));
  await until(() => darwinLaunchdJob(label), row => row.state === "absent");
  await until(() => processStartTime(status.pid), token => token !== birth);
  assert.deepEqual(identity(socket), before, "SIGKILL must leave the original socket, with no replacement launch");
  assert.equal(readFileSync(lock, "utf8"), record);
  assert.equal(await connection(socket), "ECONNREFUSED");
  writeFileSync(lock, "");
  assert.equal(lstatSync(lock).size, 0);
  ok(launchctl("enable", target));
  assert.equal(darwinLaunchdJob(label).state, "absent");
  const pin = join(dirname(socket), "proof-dead-socket");
  // Save the inode through reclaim so a reused number cannot masquerade as the old socket.
  linkSync(socket, pin);
  const plan = appResult({ op: "repair-plan" });
  assert.equal(plan.steps.find(step => step.step === "service-running")?.outcome, "fix", JSON.stringify(plan));
  const applied = app({ op: "repair-apply", digest: plan.digest, consent: ["start-stopped"] }, 100_000);
  const log = appResult({ op: "log" }).text;
  writeFileSync(join(out, "repair.log"), log);
  assert(applied.ok && applied.result?.repaired, `Repair failed: ${JSON.stringify(applied)}\n${log}`);
  const after = appResult({ op: "status" });
  assert.equal(after.state, "ready");
  assert.notEqual(processStartTime(after.pid), birth);
  assert.equal(darwinLaunchdJob(label).job?.pid, after.pid);
  assert.notDeepEqual(identity(socket), before);
  assert.equal(lstatSync(pin).nlink, 1);
  assert(log.includes(`recovered the stale socket at ${socket}`), log);
  console.log("macOS LaunchAgent Repair reclaimed the dead socket and the replacement daemon answered");
} finally {
  const installed = existsSync(plist);
  if (installed && darwinLaunchdJob(label).state === "loaded") launchctl("bootout", target);
  for (const key of ["DO_NOT_TRACK", "COTAL_TELEMETRY"]) launchctl("unsetenv", key);
  writeFileSync(join(out, "calls.json"), `${JSON.stringify(calls, null, 2)}\n`);
  if (installed && darwinLaunchdJob(label).state === "absent") rmSync(plist);
  // The disposable hosted account owns its cache and state until the runner is destroyed.
}
