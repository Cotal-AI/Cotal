import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { darwinManagerHost } from "../daemon/manager-host-darwin.js";
import { managerLaunchdDefinition, managerLaunchdDomain, observeManagerLaunchAgent, reapManagerLaunchAgent, registerManagerLaunchAgent } from "../daemon/manager-launchd-definition.js";
import { findManagerUnit } from "../daemon/manager-unit.js";

assert.equal(process.platform, "darwin");
assert.equal(process.env.RUNNER_ENVIRONMENT, "github-hosted");
await darwinManagerHost.assertAvailable();
const home = realpathSync(mkdtempSync("/tmp/cotal-manager-repro."));
const paths = { dir: home, socket: join(home, "daemon.sock"), lock: join(home, "daemon.lock"), state: home };
const space = "early-exit";
const ticket = { v: 1 as const, nonce: randomBytes(32).toString("hex"), version: "repro" };
const where = darwinManagerHost.location(home, space, paths, ticket);
const directory = dirname(where.file);
const log = join(directory, "manager-launchd.log");
const argv = ["/bin/sh", "-c", "echo fixture-exiting-before-identity; exit 42"];
const receipt = { label: where.unit, argv, sha256: managerLaunchdDefinition(where.unit, argv, log, {}).sha256 };
const target = `${managerLaunchdDomain()}/${where.unit}`;

try {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(where.file, JSON.stringify({ ...ticket, native: receipt }), { flag: "wx", mode: 0o600 });
  await registerManagerLaunchAgent(where.file, receipt, log, {});
  const deadline = Date.now() + 15_000;
  let exited = false;
  do {
    const job = await observeManagerLaunchAgent(where.file, receipt);
    assert.ok(job, "fixture launchd job disappeared before lookup");
    const printed = execFileSync("/bin/launchctl", ["print", target], { encoding: "utf8", timeout: 3_000 });
    if (job.pid === undefined && /last exit code\s*=\s*42\b/.test(printed)) {
      assert.match(readFileSync(log, "utf8"), /fixture-exiting-before-identity/);
      assert.equal(existsSync(where.identity), false);
      console.log("Fixture observed: launchd job loaded, no PID, last exit code 42, no Manager identity");
      exited = true;
      break;
    }
    await pause(100);
  } while (Date.now() < deadline);
  assert.ok(exited, "fixture did not reach the expected launchd exit state");

  await assert.rejects(findManagerUnit(home, space, paths, true, darwinManagerHost), {
    message: "The hosted Manager unit could not be verified; its registration was kept",
  });
  assert.ok(await observeManagerLaunchAgent(where.file, receipt), "lookup unexpectedly removed the loaded job");
  assert.equal(existsSync(where.file), true, "lookup unexpectedly removed the Manager ticket");
  assert.equal(existsSync(where.identity), false);
  console.log("REPRODUCED: Manager lookup refused the exited job and kept both the launchd registration and ticket");
} finally {
  if (existsSync(where.file)) await reapManagerLaunchAgent(where.file, receipt);
  rmSync(home, { recursive: true });
}
