/**
 * A daemon worker reads its hosted Manager launch pins with the environment the real `daemon serve`
 * entry leaves it, not one a test sets up.
 *
 * Runs the built `cotal daemon serve` command in a child process with the variables a rolling worker
 * unit is started with. Only the worker's own entry (`worker-lifecycle.js`) is routed, by a module
 * resolve hook, to a stub that reads the pins at that point with `supervisorLaunchPins` and the
 * process's own environment. The service manager's answers are synthetic: this process is the main
 * process of its worker unit, which binds to the daemon service. No systemd and no daemon start.
 *
 * Run: pnpm smoke:manager-supervisor-worker-env   (build first)
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";

if (process.platform !== "linux") skipSuite("manager-supervisor-worker-env: the rolling worker entry exists on Linux only");
const { check, finish } = createSuite();
const dist = join(import.meta.dirname, "../dist");
const root = mkdtempSync(join(tmpdir(), "supervisor-worker-env-"));
const out = join(root, "pins.json");
const WORKER = "cotal-daemon-worker-aa-bb.service";

const stub = `
import { writeFileSync } from 'node:fs';
import { supervisorLaunchPins } from ${JSON.stringify(pathToFileURL(join(dist, "daemon/manager-supervisor.js")).href)};
export async function runNativeDaemonWorker(_paths, _home, _version, unit) {
  const DAEMON = 'cotal-daemon.service';
  const group = (u) => '/user.slice/user-1000.slice/user@1000.service/app.slice/' + u;
  const rows = {
    [DAEMON]: { unit: DAEMON, mainPid: 1, controlGroup: group(DAEMON), invocation: '1'.repeat(32), activeState: 'active', bindsTo: [] },
    [unit]: { unit, mainPid: process.pid, controlGroup: group(unit), invocation: '3'.repeat(32), activeState: 'active', bindsTo: [DAEMON] },
  };
  const service = async (u) => { if (!rows[u]) throw new Error('no unit ' + u); return rows[u]; };
  const result = await supervisorLaunchPins({ daemonUnit: DAEMON, env: process.env, pid: process.pid, ownGroup: () => group(unit), service, pause: async () => {} });
  writeFileSync(${JSON.stringify(out)}, JSON.stringify({ unit, result }));
}`;
const child = `
import { registerHooks } from 'node:module';
const routed = 'data:text/javascript,' + encodeURIComponent(${JSON.stringify(stub)});
registerHooks({ resolve(specifier, context, next) {
  const result = next(specifier, context);
  return result.url.endsWith('/dist/daemon/worker-lifecycle.js') && !context.parentURL?.startsWith('data:') ? { url: routed, shortCircuit: true } : result;
} });
const { registry } = await import('@cotal-ai/core');
await import(${JSON.stringify(pathToFileURL(join(dist, "daemon/command.js")).href)});
await registry.resolve('command', 'daemon').run({ raw: ['serve'], positionals: ['serve'], values: {} });
`;

try {
  for (const dir of ["home", "runtime"]) mkdirSync(join(root, dir), { mode: 0o700 });
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_") && key !== "INVOCATION_ID")),
    COTAL_HOME: join(root, "home"), XDG_RUNTIME_DIR: join(root, "runtime"), DO_NOT_TRACK: "1", COTAL_TELEMETRY: "off",
    COTAL_DAEMON_WORKER_UNIT: WORKER, COTAL_DAEMON_WORKER_NONCE: "a".repeat(64), INVOCATION_ID: "3".repeat(32),
    COTAL_DAEMON_SUPERVISOR_INVOCATION: "1".repeat(32) };
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", child], { cwd: join(import.meta.dirname, ".."), env, encoding: "utf8", timeout: 60_000 });
  let read: { unit?: string; result?: { pins?: { unit: string; invocation: string }; reason?: string } } | undefined;
  try { read = JSON.parse(readFileSync(out, "utf8")); } catch { read = undefined; }
  check("the real serve entry reached the worker entry with its unit", read?.unit === WORKER, { status: run.status, stderr: run.stderr.slice(-800) });
  check("a daemon worker started by the real serve entry reads its launch pins: the daemon service and its invocation",
    read?.result?.pins?.unit === "cotal-daemon.service" && read.result.pins.invocation === "1".repeat(32), read?.result ?? null);
} finally { rmSync(root, { recursive: true, force: true }); }
finish();
