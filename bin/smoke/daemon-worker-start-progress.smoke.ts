import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const root = mkdtempSync(join(tmpdir(), "worker-start-"));
const unit = `cotal-worker-start-smoke-${process.pid}.service`;
const built = (module: string) => new URL(`../dist/daemon/${module}.js`, import.meta.url).href;
const home = join(root, "home");
const endpointEnv = { XDG_RUNTIME_DIR: join(root, "runtime") };
const version = "0.151.2";
const fixture = join(root, "fixture", `hoisted-fix2-${version}`);
const entry = join(fixture, "dist", "cotal.js");
const program = join(fixture, "dist", "cotal-program.js");
mkdirSync(join(home, "daemon"), { recursive: true, mode: 0o700 });
mkdirSync(join(root, "runtime"), { mode: 0o700 });
execFileSync(process.execPath, [fileURLToPath(new URL("./build-daemon-upgrade-fixture.mjs", import.meta.url)), join(root, "fixture"), "--workspace-source"],
  { stdio: ["ignore", "ignore", "pipe"], timeout: 300_000 });
assert.ok(readFileSync(entry).length > 0);
writeFileSync(program, `
  import { daemonPaths } from './daemon/endpoint.js';
  import { runNativeDaemonWorker } from './daemon/worker-lifecycle.js';
  import { setTimeout as pause } from 'node:timers/promises';
  const { COTAL_DAEMON_WORKER_UNIT: worker } = process.env;
  console.log('smoke worker reached its entry point');
  await pause(70_000);
  await runNativeDaemonWorker(daemonPaths(${JSON.stringify(endpointEnv)}, ${JSON.stringify(home)}), ${JSON.stringify(home)}, ${JSON.stringify(version)}, worker);
`);
const owner = join(root, "owner.mjs");
writeFileSync(owner, `
  import { execFileSync } from 'node:child_process';
  import { daemonPaths } from ${JSON.stringify(built("endpoint"))};
  import { serveDaemon } from ${JSON.stringify(built("server"))};
  import { createWorkerOwner } from ${JSON.stringify(built("worker-owner"))};
  const home = ${JSON.stringify(home)};
  const running = await serveDaemon({ paths: daemonPaths(${JSON.stringify(endpointEnv)}, home), sessionDir: home, version: ${JSON.stringify(version)},
    independentManagerUnits: true, log: console.error,
    worker: (opts, machineHome, services, notify) => createWorkerOwner({ opts, machineHome, services, notify,
      ownerUnit: ${JSON.stringify(unit)}, logicalEntry: ${JSON.stringify(entry)} }) });
  process.once('SIGTERM', () => void running.close(true));
  await running.workerReady;
  execFileSync('/usr/bin/systemd-notify', ['--ready']);
  await running.stopped;
`);

function show(): string {
  return execFileSync("systemctl", ["--user", "show", "-p", "ActiveState,Result,StatusText", unit], { encoding: "utf8" }).trim();
}

try {
  const start = performance.now();
  execFileSync("systemd-run", ["--user", "--quiet", "--no-block", `--unit=${unit}`, "--service-type=notify",
    "-p", "NotifyAccess=all", "-p", "TimeoutStartSec=60", "-p", "TimeoutStopSec=5", "--setenv=COTAL_DAEMON_NATIVE_SERVICE=1",
    `--setenv=DBUS_SESSION_BUS_ADDRESS=${process.env.DBUS_SESSION_BUS_ADDRESS ?? `unix:path=/run/user/${process.getuid!()}/bus`}`,
    `--setenv=TMPDIR=${root}`, `--setenv=HOME=${home}`,
    `--setenv=COTAL_HOME=${home}`, `--setenv=PATH=${process.env.PATH}`, "--", process.execPath, owner]);
  let state: string;
  let sawLaunchEvidence = false;
  do {
    await pause(500);
    state = show();
    sawLaunchEvidence ||= state.includes(`StatusText=Daemon worker ${version}: systemd started the worker process`);
  } while (!/^ActiveState=(active|failed|inactive)$/m.test(state) && performance.now() - start < 110_000);
  console.log(`owner after ${Math.round(performance.now() - start)} ms:\n${state}`);
  assert.match(state, /^ActiveState=active$/m, "Linux owner must remain available until its live worker initializes");
  assert.ok(performance.now() - start > 60_000, "the worker actually crossed the native service's initial timeout");
  assert.ok(sawLaunchEvidence, "systemd status showed the verified worker launch checkpoint");
} finally {
  execFileSync("systemctl", ["--user", "stop", unit]);
  try { execFileSync("systemctl", ["--user", "reset-failed", unit], { stdio: "ignore" }); } catch { /* Successful transient jobs are already unloaded. */ }
  rmSync(root, { recursive: true, force: true });
}
