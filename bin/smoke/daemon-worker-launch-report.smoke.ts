import "@cotal-ai/smoke-kit";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { systemdUserUnitDirectory } from "@cotal-ai/cli";

assert.equal(process.platform, "linux");
assert.ok(process.argv.includes("--real-systemd"), "run with --real-systemd on a test machine");
process.umask(0o022);
const unitDir = systemdUserUnitDirectory();
const root = mkdtempSync(join(tmpdir(), "worker-report-"));
const home = join(root, "daemon");
const state = join(root, "cotal");
const tools = join(root, "bin");
const unit = `cotal-daemon-${createHash("sha256").update(home).digest("hex").slice(0, 16)}.service`;
const tag = createHash("sha256").update(join(home, "daemon.lock")).digest("hex").slice(0, 12);
const source = join(unitDir, unit);
const ownerDropIn = `${source}.d`;
const workerDropIn = join(unitDir, `cotal-daemon-worker-${tag}-.service.d`);
const secret = "synthetic-password-for-the-worker-smoke";
const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))), PATH: `${tools}:${dirname(process.execPath)}:/usr/bin:/bin`, COTAL_HOME: state, COTAL_TELEMETRY: "off", COTAL_SKIP_CONNECTOR_SEED: "1" };
const suppliedFixture = process.env.COTAL_DAEMON_UPGRADE_FIXTURE;
const fixture = suppliedFixture ?? join(root, "fixture");
const entry = join(fixture, "hoisted-fix2-0.151.2", "dist", "cotal.js");
const systemctl = (...args: string[]) => execFileSync("/usr/bin/systemctl", ["--user", ...args], { timeout: 120_000, encoding: "utf8" });
const cotal = (verb: string, format = "--json") => spawnSync(process.execPath, [entry, "daemon", verb, "--daemon-home", home, format], { env, encoding: "utf8", timeout: 120_000 });

function expectStartFailure(verb: "install" | "start"): void {
  const result = cotal(verb);
  assert.equal(result.status, 3, `${verb}: ${result.error ?? result.stdout + result.stderr}`);
}

async function assertFailure(reason: RegExp): Promise<void> {
  const logFile = join(home, "daemon.log");
  const deadline = Date.now() + 120_000;
  while (!existsSync(logFile) || !readFileSync(logFile, "utf8").includes("Could not launch the daemon worker")) {
    assert.ok(Date.now() < deadline, "the daemon did not log a worker launch failure");
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  const log = readFileSync(logFile, "utf8");
  const plain = cotal("status", "--plain");
  const json = cotal("status");
  assert.match(log, reason);
  assert.equal(plain.status, 2);
  assert.match(plain.stdout + plain.stderr, /The background service could not start its worker/);
  const { error } = JSON.parse(json.stdout);
  assert.equal(json.status, 2);
  assert.match(error.message, reason);
  assert.ok(error.message.length < 260);
  assert.match(error.remedy, /journalctl --user --unit/);
  assert.ok(!(log + json.stdout + plain.stdout + plain.stderr).includes(secret));
  execFileSync("journalctl", ["--user", "--unit", unit, "--no-pager", "-n", "1"], { timeout: 5_000 });
  console.log(`PASS log and status: ${error.message}`);
}

try {
  for (const dir of [home, state, tools]) mkdirSync(dir, { mode: 0o700 });
  if (!suppliedFixture) execFileSync(process.execPath, [fileURLToPath(new URL("./build-daemon-upgrade-fixture.mjs", import.meta.url)), fixture, "--workspace-source"], { stdio: "inherit", timeout: 300_000 });
  mkdirSync(unitDir, { recursive: true, mode: 0o700 });
  mkdirSync(ownerDropIn, { mode: 0o700 });
  mkdirSync(workerDropIn, { mode: 0o700 });
  writeFileSync(join(ownerDropIn, "fixture.conf"), `[Service]\nRestartSec=10s\nEnvironment=COTAL_HOME=${state} COTAL_TELEMETRY=off COTAL_SKIP_CONNECTOR_SEED=1\n`);
  systemctl("daemon-reload");
  const program = dirname(dirname(entry));
  const mode = statSync(program).mode & 0o777;
  chmodSync(program, mode | 0o002);
  const said = "The background service did not start: other accounts can change Cotal's program files, and it only runs a program that no other account can change.";
  for (const [verb, code] of [["install", 3], ["status", 2], ["start", 3]] as const) {
    const result = cotal(verb), { error } = JSON.parse(result.stdout);
    assert.equal(result.status, code, `${verb}: ${result.stdout + result.stderr}`);
    assert.ok(error.message.startsWith(said), `${verb}: ${error.message}`);
    assert.equal(error.remedy, `Run \`chmod -R go-w ${program}\`, then \`cotal daemon start --daemon-home ${home}\`.`);
    console.log(`PASS ${verb} says why the service did not start: ${error.message} ${error.remedy}`);
  }
  execFileSync("/bin/sh", ["-c", /`(chmod [^`]+)`/.exec(JSON.parse(cotal("status").stdout).error.remedy)![1]!]);
  const fixed = cotal("start");
  assert.equal(fixed.status, 0, fixed.stdout + fixed.stderr);
  assert.equal(cotal("status").status, 0);
  assert.ok(!existsSync(join(home, "worker-startup.json")));
  console.log("PASS the command it gave fixes the start and leaves no report behind");
  systemctl("stop", unit);
  systemctl("stop", `cotal-daemon-worker-${tag}-*.service`);
  rmSync(join(home, "daemon.log"), { force: true });

  writeFileSync(join(workerDropIn, "fixture.conf"), "[Unit]\nRefuseManualStart=yes\n");
  systemctl("daemon-reload");
  expectStartFailure("start");
  await assertFailure(/refus(?:e|ed) manual start/);

  systemctl("stop", unit);
  rmSync(join(home, "daemon.log"));
  writeFileSync(join(workerDropIn, "fixture.conf"), `[Service]\nWorkingDirectory=${join(root, "missing")}\n`);
  systemctl("daemon-reload");
  expectStartFailure("start");
  await assertFailure(/200\/CHDIR/);

  systemctl("stop", unit);
  rmSync(join(home, "daemon.log"));
  rmSync(join(workerDropIn, "fixture.conf"));
  systemctl("daemon-reload");
  writeFileSync(join(tools, "systemd-run"), `#!/bin/sh\nprintf 'Environment=COTAL_SMOKE_SECRET=%s\\n' '${secret}' >&2\nexit 42\n`, { mode: 0o700 });
  expectStartFailure("start");
  await assertFailure(/systemd-run exited with code 42/);

  rmSync(join(tools, "systemd-run"));
  // Let systemd's scheduled retry start the worker after the fault is removed.
  const deadline = Date.now() + 120_000;
  while (systemctl("show", unit, "-p", "ActiveState", "--value").trim() !== "active") {
    assert.ok(Date.now() < deadline, "worker did not recover on the next start");
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  const recovered = cotal("status");
  assert.equal(recovered.status, 0);
  const doc = JSON.parse(recovered.stdout);
  assert.equal(doc.result.state, "ready");
  assert.ok(!recovered.stdout.includes("earlier launch failure"));
  assert.ok(!doc.warnings.some((warning: { code: string }) => warning.code === "TARGET_UNAVAILABLE"));
  const plain = cotal("status", "--plain");
  assert.match(plain.stdout + plain.stderr, /started its worker after an earlier launch failure/);
  console.log("PASS scheduled restart recovers and status reports it");
  systemctl("restart", unit);
  const clean = cotal("status", "--plain");
  assert.equal(clean.status, 0);
  assert.ok(!(clean.stdout + clean.stderr).includes("earlier launch failure"));
  assert.ok(!existsSync(join(home, "worker-startup.json")));
  console.log("PASS clean restart clears the earlier recovery report");
} finally {
  if (existsSync(source)) systemctl("disable", "--now", unit);
  systemctl("stop", `cotal-daemon-worker-${tag}-*.service`);
  rmSync(source, { force: true });
  rmSync(ownerDropIn, { recursive: true, force: true });
  rmSync(workerDropIn, { recursive: true, force: true });
  systemctl("daemon-reload");
  rmSync(root, { recursive: true, force: true });
}
