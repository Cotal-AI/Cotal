import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { darwinManagerHost } from "../daemon/manager-host-darwin.js";
import { managerLaunchctl, managerLaunchdDefinition, managerLaunchdDomain, managerLaunchdSource, observeManagerLaunchAgent, reapManagerLaunchAgent, registerManagerLaunchAgent } from "../daemon/manager-launchd-definition.js";
import { findManagerUnit, launchManagerUnit } from "../daemon/manager-unit.js";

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
const argv = ["/bin/sh", "-c", "trap 'echo fixture-exiting-before-identity; exit 42' TERM; while :; do /bin/sleep 1; done"];
const receipt = { label: where.unit, argv, sha256: managerLaunchdDefinition(where.unit, argv, log, {}).sha256 };
const target = `${managerLaunchdDomain()}/${where.unit}`;

async function startReplacement() {
  const runtime = join(home, "runtime", "dist", "daemon");
  mkdirSync(runtime, { recursive: true, mode: 0o700 });
  const node = join(home, "node");
  const entry = join(home, "replacement.mjs");
  const entrypoint = new URL("../daemon/manager-launchd-entry.ts", import.meta.url).href;
  const unitModule = new URL("../daemon/manager-unit.ts", import.meta.url).href;
  const tsx = import.meta.resolve("tsx");
  copyFileSync(process.execPath, node);
  writeFileSync(join(home, "package.json"), '{"type":"module"}');
  writeFileSync(join(runtime, "manager-launchd-entry.js"), `await import(${JSON.stringify(entrypoint)});\n`);
  writeFileSync(entry, `
import { serveManagerUnit } from ${JSON.stringify(unitModule)};
const unit = await serveManagerUnit(${JSON.stringify(home)}, ${JSON.stringify(space)}, ${JSON.stringify(paths)}, "replacement", process.argv.at(-1));
process.on("SIGTERM", () => { unit.close(); process.exit(0); });
setInterval(() => {}, 1000);
`);
  const replacement = await launchManagerUnit(home, space, paths, "replacement", node,
    [`--import=${tsx}`, entry, "__machine-manager"], home, { DO_NOT_TRACK: "1", COTAL_TELEMETRY: "off" });
  try {
    assert.equal(replacement.version, "replacement");
    assert.ok(existsSync(where.identity), "the replacement did not publish its identity");
    await replacement.verifyNative();
    console.log("PASS: a new Manager for the same space started and published its identity");
  } finally {
    const saved = JSON.parse(readFileSync(where.file, "utf8"));
    const replacementWhere = darwinManagerHost.location(home, space, paths, saved);
    const identity = JSON.parse(readFileSync(where.identity, "utf8"));
    await darwinManagerHost.stop(replacementWhere, identity, identity.invocation, saved);
    replacement.release();
    rmSync(where.file);
  }
}

try {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(where.file, JSON.stringify({ ...ticket, native: receipt }), { flag: "wx", mode: 0o600 });
  await registerManagerLaunchAgent(where.file, receipt, log, {});
  const startDeadline = Date.now() + 15_000;
  let livePid: number | undefined;
  do {
    livePid = (await observeManagerLaunchAgent(where.file, receipt))?.pid;
    if (livePid !== undefined) break;
    await pause(100);
  } while (Date.now() < startDeadline);
  assert.ok(livePid, "fixture did not start");
  await assert.rejects(findManagerUnit(home, space, paths, true, darwinManagerHost), {
    message: "The hosted Manager unit could not be verified; its registration was kept",
  });
  assert.equal((await observeManagerLaunchAgent(where.file, receipt))?.pid, livePid);
  assert.equal(existsSync(where.identity), false);
  console.log("PASS: Manager lookup kept the live launchd job before identity publication");
  await managerLaunchctl(["kill", "TERM", target]);
  const deadline = Date.now() + 15_000;
  let exited = false;
  let observed = "";
  do {
    const job = await observeManagerLaunchAgent(where.file, receipt);
    assert.ok(job, "fixture launchd job disappeared before lookup");
    const printed = execFileSync("/bin/launchctl", ["print", target], { encoding: "utf8", timeout: 3_000 });
    observed = printed;
    if (job.pid === undefined && /last exit code\s*=\s*42\b/.test(printed)) {
      assert.match(readFileSync(log, "utf8"), /fixture-exiting-before-identity/);
      assert.equal(existsSync(where.identity), false);
      console.log("Fixture observed: launchd job loaded, no PID, last exit code 42, no Manager identity");
      exited = true;
      break;
    }
    await pause(100);
  } while (Date.now() < deadline);
  assert.ok(exited, `fixture did not reach the expected launchd exit state:\n${observed}`);

  console.log(observed);
  const source = managerLaunchdSource(where.file, receipt.label);
  const originalSource = readFileSync(source);
  try {
    writeFileSync(source, Buffer.concat([originalSource, Buffer.from("\n")]));
    await assert.rejects(findManagerUnit(home, space, paths, true, darwinManagerHost), /could not be verified against its exact recorded digest/);
    assert.equal(existsSync(where.file), true, "lookup removed a ticket without source proof");
    execFileSync("/bin/launchctl", ["print", target], { timeout: 3_000 });
    console.log("PASS: Manager lookup kept the exited job and ticket when source verification failed");
  } finally {
    writeFileSync(source, originalSource);
  }
  assert.equal(await findManagerUnit(home, space, paths, true, darwinManagerHost), undefined);
  assert.equal(await observeManagerLaunchAgent(where.file, receipt), undefined, "lookup left the exited job loaded");
  assert.equal(existsSync(where.file), false, "lookup left the Manager ticket in place");
  assert.equal(existsSync(where.identity), false);
  console.log("PASS: Manager lookup removed the exited launchd job and its ticket before identity publication");
  await startReplacement();
} finally {
  if (existsSync(where.file)) {
    const saved = JSON.parse(readFileSync(where.file, "utf8"));
    const recorded = saved.native as typeof receipt;
    const service = `${managerLaunchdDomain()}/${recorded.label}`;
    const job = await observeManagerLaunchAgent(where.file, recorded);
    if (job?.pid !== undefined) {
      await managerLaunchctl(["kill", "TERM", service]);
      const deadline = Date.now() + 5_000;
      while ((await observeManagerLaunchAgent(where.file, recorded))?.pid !== undefined && Date.now() < deadline) await pause(100);
    }
    await reapManagerLaunchAgent(where.file, recorded);
  }
  rmSync(home, { recursive: true });
}
