/**
 * Startup update-recovery and `systemctl --user start` recovery proofs:
 *
 *  Cell 1: Shared systemd start constants (`DAEMON_SYSTEMD_START_TIMEOUT_SEC === 60`,
 *          `DAEMON_SYSTEMD_START_TIMEOUT_MS === 65_000`, `DAEMON_SYSTEMD_RECOVERY_WAIT_MS === 60_000`)
 *          and `renderDaemonUnit` `TimeoutStartSec=60`.
 *  Cell 2: `withNativeStartupRecoveryReconcile` and `restoreParkedStartupReceipt` unit and crash-safety
 *          matrix: Linux-only (`darwin` and `win32` never park `service-unit.json`); parks
 *          `<state>/service-unit.json` at `<state>/service-startup-recovery.json` under
 *          `service-startup-recovery.lock` only for native startup of the default daemon; leaves
 *          `service-repair.lock` free and the child environment untouched; restores the receipt after
 *          both child success and child throw; and automatically restores an orphaned parked receipt
 *          on subsequent `preflightInstalledDaemon` / `planInstall` / `startInstalled` calls.
 *  Cell 3: Built-CLI reconcile child spawned through `withNativeStartupRecoveryReconcile` on native
 *          Linux `daemon serve` succeeds for BOTH `preparedRestart: true` (printing
 *          `hosted Manager continuity: daemon lifetime proves no live host`) and deferred-admission
 *          (`preparedRestart: false`), keeps its unchanged `XDG_RUNTIME_DIR`, skips
 *          `waitForInstalledDaemonGeneration`, and leaves `service-unit.json` restored afterward.
 *  Cell 4: Built-CLI reconcile child under foreground `daemon serve` (no `COTAL_DAEMON_NATIVE_SERVICE=1`)
 *          keeps `service-unit.json` in place and runs `waitForInstalledDaemonGeneration`.
 *  Cell 5: Built-CLI reconcile child under `cotal update` parent (even with `COTAL_DAEMON_NATIVE_SERVICE=1`)
 *          keeps `service-unit.json` in place and runs `waitForInstalledDaemonGeneration`.
 *  Cell 6: `startSystemdDaemonUnit` passes derived `65_000` ms timeout to `systemctl --user start`,
 *          suspends both `.update-closure.lock` and `service-repair.lock` across `systemctl start` AND
 *          the post-start recovery wait, requires the reply's `version === previous` (rejecting wrong
 *          versions), and returns `{ recoveredVersion: previous }`.
 *  Cell 7: Refusal surface preservation across both styles:
 *          - `"unit-control"` (`startInstalled` / `startEnabledInstalled`) preserves exact
 *            the underlying unit-control refusal, including exit `3` on nonzero exit or timeout.
 *            The public `daemon start` resume path keeps its own message and `target: null` (Cell 9).
 *          - `"daemon-restart"` (`restartInstalled`) preserves exact `OPERATION_UNKNOWN` message,
 *            `target: { unit }`, and remedy on non-zero exit across all 6 missing-proof cases, plus
 *            wrong-version timeout.
 *  Cell 8: Race-free bounded, announced lock re-acquisition and failure handling
 *          (`claimSuspendableDaemonClosure` and `claimSuspendableServiceRepairLock`):
 *          - Direct `acquireLockAsync` with `waitMs: 0` inside the bounded inspection loop eliminates
 *            the 300-second `claim(true)` race, checks `readUpdateRecovery()` both before and after
 *            acquisition (releasing and refusing if an interrupted update needs restoration), announces
 *            both active-updater (`waiting for a Cotal update to finish`) and generic writer waits on
 *            stderr, and converts timeout into a clean `DEPENDENCY_UNAVAILABLE` `CommandFailure`.
 *          - Built-CLI `cotal daemon start --json` with a live external process seizing
 *            `service-repair.lock` during suspended recovery prints
 *            `waiting for another daemon service operation to finish` on real stderr and succeeds once
 *            the external holder releases.
 *  Cell 9: Built-CLI `cotal daemon start --json` end-to-end:
 *          (a) Startup recovery exit (`status !== 0` + `"null\n"` tombstone) followed by `Restart=always`
 *              spawning a real `daemon serve` succeeds with non-enumerable `recoveredVersion` (unchanged
 *              JSON result keys).
 *          (b) A killed restoring owner leaves a record that permits a bounded, announced start.
 *          (c) Non-recovery `systemctl start` failure preserves the public JSON envelope and exit `3`.
 *  Cell 10: Built-CLI `cotal daemon setup --json` PATH-refresh (`restartInstalled`) + version-pin proofs:
 *          (a) PATH-refresh restart taking ~35s (exceeding the old 30s `nativeRun` timeout) + startup
 *              recovery to `previous` version (`"0.182.1"` while CLI is `version`) rewrites unit `PATH`,
 *              suspends `.update-closure.lock` and `service-repair.lock` across both `systemctl start` and
 *              the recovery wait, pins `waitForDaemon` to `"0.182.1"`, and exits `0`.
 *          (b) Version-mismatch restart (`ensureInstalledUnderClosure`) with startup recovery reports
 *              `restarted through its recorded service to load Cotal 0.182.1` (the restored `previous`
 *              version actually loaded, never the interrupted target version), including when followed by
 *              a PATH refresh (`c10d-vm-path`).
 *          (c) `refreshServiceForApplication` (desktop agent-app install path) pins post-recovery
 *              `waitForDaemon` to `recoveredVersion`.
 *  Cell 11: Offline interrupted upgrades for prepared restart and deferred admission. Native
 *           startup restores the prior version without waiting on its own service. SIGKILL during
 *           recovery exercises the next native start and the next operator update independently.
 *           DAEMON_RECOVERY_STOCK_FIXTURE adds the same kill test for a genuine npm 0.185.4 package.
 */
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import {
  clearUpdateRecovery,
  CommandFailure,
  exitCode,
  inspectLock,
  processStartToken,
  readUpdateRecovery,
  SEEDED_EXTENSIONS,
  writeUpdateRecovery,
} from "@cotal-ai/workspace";
import { createSuite, killAndAwaitExit, skipSuite } from "@cotal-ai/smoke-kit";
import { queryDaemon } from "../daemon/client.js";
import { DAEMON_PROTOCOL_VERSION, daemonPaths } from "../daemon/endpoint.js";
import { preflightInstalledDaemon, renderDaemonUnit, type NativeResult, type NativeRun } from "../daemon/install.js";
import { processBirth } from "../daemon/lifetime.js";
import { serveDaemon } from "../daemon/server.js";
import {
  claimSuspendableDaemonClosure,
  claimSuspendableServiceRepairLock,
  DAEMON_SYSTEMD_RECOVERY_WAIT_MS,
  DAEMON_SYSTEMD_START_CALL_MARGIN_SEC,
  DAEMON_SYSTEMD_START_TIMEOUT_MS,
  DAEMON_SYSTEMD_START_TIMEOUT_SEC,
  restoreParkedStartupReceipt,
  startSystemdDaemonUnit,
  startupRecoveryParkedReceiptFile,
  startupRecoveryReceiptLockFile,
  withNativeStartupRecoveryReconcile,
} from "../daemon/startup-recovery.js";

for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];

if (process.platform !== "linux") skipSuite("daemon-startup-recovery: Linux only");

const { check, finish } = createSuite();
const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const cli = join(repo, "bin/dist/cotal.js");
const version = (JSON.parse(readFileSync(join(repo, "bin/package.json"), "utf8")) as { version: string }).version;
const root = realpathSync(mkdtempSync(join(tmpdir(), "dsr-")));
// Runs only the live-owner rollback cell, for a quick red or green check of that one case.
const liveOwnerOnly = process.argv.includes("--live-owner-only");

function cleanBaseEnv(directory: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => !key.startsWith("COTAL_") && !["NODE_OPTIONS", "NODE_PATH"].includes(key),
      ),
    ),
    USER: process.env.USER || "runner",
    LOGNAME: process.env.LOGNAME || process.env.USER || "runner",
    HOME: join(directory, "home"),
    COTAL_HOME: join(directory, "home", ".cotal"),
    XDG_CONFIG_HOME: join(directory, "config"),
    XDG_RUNTIME_DIR: join(directory, "run"),
    XDG_CACHE_HOME: join(directory, "cache"),
    XDG_DATA_HOME: join(directory, "data"),
    XDG_STATE_HOME: join(directory, "state"),
    TMPDIR: join(directory, "tmp"),
    DO_NOT_TRACK: "1",
    COTAL_TELEMETRY: "off",
    NO_COLOR: "1",
  };
  for (const key of [
    "HOME",
    "COTAL_HOME",
    "XDG_CONFIG_HOME",
    "XDG_RUNTIME_DIR",
    "XDG_CACHE_HOME",
    "XDG_DATA_HOME",
    "XDG_STATE_HOME",
    "TMPDIR",
  ] as const) {
    mkdirSync(env[key]!, { recursive: true, mode: 0o700 });
  }
  return env;
}

function writeSeedState(configDir: string, ver: string): void {
  const seed = join(configDir, "cotal", "seed");
  mkdirSync(seed, { recursive: true, mode: 0o700 });
  const names = Object.keys(SEEDED_EXTENSIONS);
  for (const file of ["authority.json", "authority.bak.json"]) {
    writeFileSync(join(seed, file), JSON.stringify({ everSeeded: names }), { mode: 0o600 });
  }
  writeFileSync(join(seed, "witness.json"), JSON.stringify({ initialized: true, firstGeneration: ver }), { mode: 0o600 });
  writeFileSync(join(seed, "stamp.json"), JSON.stringify({ generation: ver }), { mode: 0o600 });
}

async function killWhileReconciling(entry: string, dir: string, env: NodeJS.ProcessEnv, paths: ReturnType<typeof daemonPaths>) {
  const checkpoint = join(dir, "reconcile-pid");
  const intentFile = join(paths.state, "service-startup-rollback.json");
  const published = join(dir, "rollback-published");
  const preload = join(dir, "hold-reconcile.mjs");
  writeFileSync(preload, `import fs, { existsSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
if (process.argv.at(-1) === 'serve') {
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (to === ${JSON.stringify(entry)} && !existsSync(${JSON.stringify(intentFile)})) {
      throw new Error('previous entry published before recording rollback');
    }
    rename(from, to);
    if (to === ${JSON.stringify(entry)}) writeFileSync(${JSON.stringify(published)}, '1');
  };
  syncBuiltinESMExports();
}
if (process.argv.at(-1) === 'update' && process.env.COTAL_UPDATE_PARENT === String(process.ppid)) {
  writeFileSync(${JSON.stringify(checkpoint)}, String(process.pid));
  await new Promise(resolve => setTimeout(resolve, 25000));
}
`, { mode: 0o600 });
  const parent = spawn(process.execPath, [entry, "daemon", "serve"], {
    cwd: dir, env: { ...env, NODE_OPTIONS: `--import=${preload}` }, stdio: ["ignore", "pipe", "pipe"], detached: true,
  });
  let output = "";
  parent.stdout.on("data", chunk => { output = (output + String(chunk)).slice(-12_000); });
  parent.stderr.on("data", chunk => { output = (output + String(chunk)).slice(-12_000); });
  const exited = new Promise<NodeJS.Signals | null>((resolve, reject) => {
    parent.once("error", reject);
    parent.once("exit", (_code, signal) => resolve(signal));
  });
  try {
    const deadline = Date.now() + 45_000;
    while (!existsSync(checkpoint) && parent.exitCode === null && Date.now() < deadline) await delay(25);
    if (!existsSync(checkpoint)) throw new Error(`native rollback did not launch its reconcile child: ${output}`);
    const clean = existsSync(published) && !existsSync(join(paths.state, "service-unit.json")) && existsSync(startupRecoveryParkedReceiptFile(paths));
    const intent = JSON.parse(readFileSync(intentFile, "utf8"));
    if (!parent.kill("SIGKILL") || await exited !== "SIGKILL") throw new Error("the native recovery parent was not killed");
    process.kill(Number(readFileSync(checkpoint, "utf8")), "SIGKILL");
    return { clean, intent, output };
  } finally {
    killRecoveryGroups(parent.pid, env.TMPDIR!);
    await exited;
  }
}

async function verifyRestoredStartup(entry: string, dir: string, env: NodeJS.ProcessEnv, paths: ReturnType<typeof daemonPaths>, ver: string, auto: boolean): Promise<boolean> {
  const serve = () => spawn(process.execPath, [entry, "daemon", "serve"], { cwd: dir, env, stdio: "ignore", detached: true });
  let daemon = serve();
  try {
    const deadline = Date.now() + 45_000;
    while (daemon.exitCode === null && !existsSync(paths.socket) && Date.now() < deadline) await delay(25);
    if (daemon.exitCode === 3) daemon = serve();
    while (Date.now() < deadline && daemon.exitCode === null) {
      const reply = await queryDaemon({ paths, timeoutMs: 1500 }).catch(() => undefined);
      if (reply?.ok && reply.result.pid === daemon.pid && reply.result.version === ver && reply.result.update?.automatic === auto && !reply.result.update.lastResult.includes("verifying native service ownership")) return true;
      await delay(100);
    }
    return false;
  } finally {
    if (daemon.exitCode === null && daemon.signalCode === null) await killAndAwaitExit(daemon);
    killRecoveryGroups(daemon.pid, env.TMPDIR!);
  }
}

/** A daemon that started on the previous release while an updater owned the closure keeps running
 *  after that updater dies and the guarded rollback restores the same release. */
async function liveOwnerRestore(label: string, dir: string, env: NodeJS.ProcessEnv, entry: string, ownerScript: string, paths: ReturnType<typeof daemonPaths>): Promise<void> {
  const wait = async (ready: () => boolean, what: string) => {
    const deadline = Date.now() + 45_000;
    while (!ready() && Date.now() < deadline) await delay(25);
    if (!ready()) throw new Error(`${label}: ${what} did not happen`);
  };
  const owner = spawn(process.execPath, [ownerScript], { cwd: dir, env, stdio: "ignore", detached: true });
  const ownerEnded = new Promise(resolve => owner.once("exit", resolve));
  let daemon: ReturnType<typeof spawn> | undefined;
  let output = "";
  try {
    await wait(() => existsSync(join(dir, "owner-ready")), "the live updater journal");
    daemon = spawn(process.execPath, [entry, "daemon", "serve"], { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
    daemon.stdout!.on("data", chunk => { output = (output + String(chunk)).slice(-12_000); });
    daemon.stderr!.on("data", chunk => { output = (output + String(chunk)).slice(-12_000); });
    await wait(() => output.includes("daemon ready at"), "daemon startup under the live updater");
    const before = await queryDaemon({ paths, timeoutMs: 2000 });
    writeFileSync(join(dir, "owner-publish"), "1");
    await wait(() => existsSync(join(dir, "owner-published")), "publication by the live updater");
    owner.kill("SIGKILL");
    await ownerEnded;
    await wait(() => /Restored cotal-ai@|recovery refused|remains paused/.test(output), "guarded recovery after the updater died");
    await delay(3000);
    const after = await queryDaemon({ paths, timeoutMs: 2000 }).catch(error => ({ ok: false as const, error: String(error) }));
    check(`${label}: a daemon already on the restored release keeps running after guarded rollback`,
      before.ok && after.ok && after.result.pid === daemon.pid && after.result.version === before.result.version &&
      output.includes(`Restored cotal-ai@${before.result.version}`) && !output.includes("restarting the recorded service") && daemon.exitCode === null,
      { before, after, exit: daemon.exitCode, output });
  } finally {
    if (owner.exitCode === null && owner.signalCode === null) owner.kill("SIGKILL");
    await ownerEnded;
    if (daemon && daemon.exitCode === null && daemon.signalCode === null) await killAndAwaitExit(daemon);
    killRecoveryGroups(daemon?.pid, env.TMPDIR!);
  }
}

async function proveNonStagedPreflightWait(dir: string): Promise<void> {
  const env = cleanBaseEnv(dir);
  const paths = daemonPaths(env, env.COTAL_HOME!);
  const native = join(dir, "native");
  const unitDir = join(env.XDG_CONFIG_HOME!, "systemd", "user");
  for (const path of [native, paths.state, unitDir]) mkdirSync(path, { recursive: true, mode: 0o700 });
  env.PATH = `${native}:${env.PATH}`;
  env.COTAL_ALLOW_CHECKOUT_SEED = "1";
  env.npm_config_registry = "http://127.0.0.1:1";
  env.npm_config_fetch_retries = "0";
  const unit = "cotal-daemon.service";
  const unitPath = join(unitDir, unit);
  const source = `[Service]\nExecStart="${process.execPath}" "${cli}" daemon serve\n`;
  writeFileSync(unitPath, source, { mode: 0o600 });
  writeFileSync(join(paths.state, "service-unit.json"), JSON.stringify({ v: 1, mechanism: "systemd-user", unit, unitPath, unitSha256: createHash("sha256").update(source).digest("hex"), installedAt: new Date().toISOString() }), { mode: 0o600 });
  writeFileSync(join(native, "systemctl"), `#!/bin/sh\nif [ "$*" = '--user show-environment' ]; then printf 'XDG_CONFIG_HOME=%s\\n' "$XDG_CONFIG_HOME"; else exit 99; fi\n`, { mode: 0o700 });
  const checking = join(dir, "checking-version");
  const published = join(dir, "published-version");
  writeFileSync(join(native, "npm"), `#!${process.execPath}
const fs = require('node:fs');
if (process.argv.slice(2,5).join(' ') === 'view cotal-ai@latest version') {
  fs.writeFileSync(${JSON.stringify(checking)}, '1');
  const deadline = Date.now() + 20000;
  const timer = setInterval(() => {
    if (fs.existsSync(${JSON.stringify(published)})) { clearInterval(timer); console.log('"999.0.0"'); }
    else if (Date.now() >= deadline) process.exit(1);
  }, 25);
} else { console.error('npm ERR! code ENETUNREACH'); process.exit(1); }
`, { mode: 0o700 });
  const child = spawn(process.execPath, [cli, "update", "--self"], { cwd: dir, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let out = "", err = "";
  child.stdout.on("data", chunk => { out += String(chunk); });
  child.stderr.on("data", chunk => { err += String(chunk); });
  const exited = new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
  const wait = async (test: () => boolean) => {
    const deadline = Date.now() + 30_000;
    while (!test() && child.exitCode === null && Date.now() < deadline) await delay(25);
    return test();
  };
  try {
    if (!await wait(() => existsSync(checking))) throw new Error(`checkout update did not start its version lookup: ${out}${err}`);
    const waited = await withNativeStartupRecoveryReconcile(async () => {
      writeFileSync(published, "1");
      return wait(() => err.includes("waiting for another daemon service operation to finish"));
    }, { stateDir: paths.state, env: { ...env, COTAL_DAEMON_NATIVE_SERVICE: "1" } });
    const code = await exited;
    check("non-staged update announces the parked receipt wait and continues to release checks", waited && code === 0 && out.includes("release archives") && !err.includes("installed daemon preflight"), { code, out, err });
  } finally {
    killRecoveryGroups(child.pid, env.TMPDIR!);
    await exited;
  }
}

/** Update children can start separate groups. Identify only this fixture's groups by their private temporary directory. */
function killRecoveryGroups(servePid: number | undefined, tmp: string): void {
  const killGroup = (group: number): void => {
    try { process.kill(-group, "SIGKILL"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
  };
  const groups = new Set<number>();
  if (servePid !== undefined) killGroup(servePid);
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const status = readFileSync(`/proc/${entry}/stat`, "utf8");
      const group = Number(status.slice(status.lastIndexOf(")") + 2).split(" ")[2]);
      if (group <= 1 || groups.has(group) || !Number.isSafeInteger(group)) continue;
      if (readFileSync(`/proc/${entry}/environ`, "utf8").split("\0").includes(`TMPDIR=${tmp}`)) groups.add(group);
    } catch (error) {
      if (!["ENOENT", "ESRCH", "EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
  }
  for (const group of groups) killGroup(group);
}

try {
  // ---- Cell 1: Shared TimeoutStartSec=60 and derived 65_000 / 60_000 ms constants ----
  if (!liveOwnerOnly) {
    check("TimeoutStartSec constant is 60s", DAEMON_SYSTEMD_START_TIMEOUT_SEC === 60);
    check("start call margin is 5s", DAEMON_SYSTEMD_START_CALL_MARGIN_SEC === 5);
    check("derived systemctl start call timeout is 65_000 ms", DAEMON_SYSTEMD_START_TIMEOUT_MS === 65_000);
    check("derived post-start recovery wait is 60_000 ms", DAEMON_SYSTEMD_RECOVERY_WAIT_MS === 60_000);
    const savedArgv1 = process.argv[1];
    const savedExecArgv = process.execArgv;
    const savedPath = process.env.PATH;
    let rendered: ReturnType<typeof renderDaemonUnit>;
    try {
      process.argv[1] = cli;
      process.execArgv = [];
      process.env.PATH = (savedPath ?? "/usr/local/bin:/usr/bin:/bin")
        .split(":")
        .filter((entry) => isAbsolute(entry))
        .join(":");
      rendered = renderDaemonUnit(join(root, "unit-check"), undefined);
    } finally {
      process.argv[1] = savedArgv1;
      process.execArgv = savedExecArgv;
      if (savedPath === undefined) delete process.env.PATH;
      else process.env.PATH = savedPath;
    }
    check(
      "renderDaemonUnit writes TimeoutStartSec=60 from shared constant",
      rendered.bytes.includes(`\nTimeoutStartSec=${DAEMON_SYSTEMD_START_TIMEOUT_SEC}\n`),
    );
  }

  // ---- Cell 2: withNativeStartupRecoveryReconcile and restoreParkedStartupReceipt matrix ----
  if (!liveOwnerOnly) {
    const dir2 = join(root, "cell2-park-receipt");
    mkdirSync(dir2, { recursive: true, mode: 0o700 });
    const env2 = cleanBaseEnv(dir2);
    const paths2 = daemonPaths(env2, env2.COTAL_HOME!);
    mkdirSync(paths2.state, { recursive: true, mode: 0o700 });
    const unitDir2 = join(env2.XDG_CONFIG_HOME!, "systemd", "user");
    mkdirSync(unitDir2, { recursive: true, mode: 0o700 });
    const unitPath2 = join(unitDir2, "cotal-daemon.service");
    const unitBytes2 = [
      "[Unit]",
      "Description=Cotal machine daemon",
      "",
      "[Service]",
      "Type=notify",
      "NotifyAccess=all",
      "TimeoutStartSec=60",
      `Environment=PATH="${process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin"}"`,
      "Environment=COTAL_DAEMON_NATIVE_SERVICE=1",
      `ExecStart="${process.execPath}" "${cli}" "daemon" "serve"`,
      "Restart=always",
      "OOMPolicy=continue",
      "",
    ].join("\n");
    writeFileSync(unitPath2, unitBytes2, { mode: 0o600 });
    const receiptPath2 = join(paths2.state, "service-unit.json");
    const parkedPath2 = startupRecoveryParkedReceiptFile(paths2);
    const receiptText2 = `${JSON.stringify({
      v: 1,
      mechanism: "systemd-user",
      unit: "cotal-daemon.service",
      unitPath: unitPath2,
      unitSha256: createHash("sha256").update(unitBytes2).digest("hex"),
      installedAt: new Date().toISOString(),
    })}\n`;
    writeFileSync(receiptPath2, receiptText2, { mode: 0o600 });

    const nativeEnv2: NodeJS.ProcessEnv = { ...env2, COTAL_DAEMON_NATIVE_SERVICE: "1" };
    let parkedDuringNative = false;
    let parkLockHeldDuringNative = false;
    let serviceLockFreeDuringNative = false;
    await withNativeStartupRecoveryReconcile(
      async () => {
        parkedDuringNative = !existsSync(receiptPath2) && existsSync(parkedPath2);
        parkLockHeldDuringNative = inspectLock(startupRecoveryReceiptLockFile(paths2)).state === "active";
        serviceLockFreeDuringNative = inspectLock(join(paths2.state, "service-repair.lock")).state !== "active";
      },
      { stateDir: paths2.state, env: nativeEnv2, platform: "linux" },
    );
    check(
      "native Linux startup recovery parks service-unit.json under service-startup-recovery.lock with service-repair.lock free for child preflight, then restores it on return",
      parkedDuringNative &&
        parkLockHeldDuringNative &&
        serviceLockFreeDuringNative &&
        existsSync(receiptPath2) &&
        !existsSync(parkedPath2) &&
        readFileSync(receiptPath2, "utf8") === receiptText2 &&
        nativeEnv2.XDG_RUNTIME_DIR === env2.XDG_RUNTIME_DIR,
    );

    // Restores receipt even when inner reconcile throws
    let threw2 = false;
    try {
      await withNativeStartupRecoveryReconcile(
        async () => {
          throw new Error("simulated reconcile error");
        },
        { stateDir: paths2.state, env: nativeEnv2, platform: "linux" },
      );
    } catch {
      threw2 = true;
    }
    check(
      "native Linux startup recovery restores service-unit.json even when reconcile throws",
      threw2 && existsSync(receiptPath2) && !existsSync(parkedPath2),
    );

    // Non-Linux platforms, foreground daemon serve, and explicit --daemon-home never park service-unit.json
    for (const platform of ["darwin", "win32"] as const) {
      let stayed = false;
      await withNativeStartupRecoveryReconcile(
        async () => {
          stayed = existsSync(receiptPath2) && !existsSync(parkedPath2);
        },
        { stateDir: paths2.state, env: nativeEnv2, platform },
      );
      check(`leaves service-unit.json untouched on ${platform}`, stayed);
    }
    let stayedForeground = false;
    await withNativeStartupRecoveryReconcile(
      async () => {
        stayedForeground = existsSync(receiptPath2) && !existsSync(parkedPath2);
      },
      { stateDir: paths2.state, env: env2, platform: "linux" },
    );
    check("leaves service-unit.json untouched on foreground daemon serve without COTAL_DAEMON_NATIVE_SERVICE=1", stayedForeground);

    let stayedCustomHome = false;
    await withNativeStartupRecoveryReconcile(
      async () => {
        stayedCustomHome = existsSync(receiptPath2) && !existsSync(parkedPath2);
      },
      { stateDir: paths2.state, daemonHome: join(dir2, "custom-home"), env: nativeEnv2, platform: "linux" },
    );
    check("leaves service-unit.json untouched when --daemon-home is specified", stayedCustomHome);

    // Orphaned parked receipt (e.g. SIGKILL mid-reconcile) is automatically restored by preflightInstalledDaemon / restoreParkedStartupReceipt
    writeFileSync(parkedPath2, receiptText2, { mode: 0o600 });
    rmSync(receiptPath2, { force: true });
    const nativeBin2 = join(dir2, "native");
    mkdirSync(nativeBin2, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(nativeBin2, "systemctl"),
      `#!${process.execPath}
const args = process.argv.slice(2);
if (args.join(" ") === "--user show-environment") {
  console.log(${JSON.stringify(`XDG_CONFIG_HOME=${env2.XDG_CONFIG_HOME}`)});
  process.exit(0);
}
if (args.some(a => a.includes("UnitFileState"))) {
  console.log("enabled");
  process.exit(0);
}
process.exit(0);
`,
      { mode: 0o700 },
    );
    const savedXdg2 = process.env.XDG_CONFIG_HOME;
    const savedPath2 = process.env.PATH;
    const savedArgv2 = process.argv[1];
    const savedExecArgv2 = process.execArgv;
    try {
      process.env.XDG_CONFIG_HOME = env2.XDG_CONFIG_HOME;
      process.env.PATH = `${nativeBin2}:${savedPath2 ?? ""}`;
      process.argv[1] = cli;
      process.execArgv = [];
      const preflighted = preflightInstalledDaemon(paths2);
      check(
        "preflightInstalledDaemon automatically restores orphaned service-startup-recovery.json when service-repair.lock is free",
        preflighted && existsSync(receiptPath2) && !existsSync(parkedPath2) && readFileSync(receiptPath2, "utf8") === receiptText2,
      );
    } finally {
      if (savedXdg2 === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = savedXdg2;
      if (savedPath2 === undefined) delete process.env.PATH;
      else process.env.PATH = savedPath2;
      process.argv[1] = savedArgv2;
      process.execArgv = savedExecArgv2;
    }
    // Duplicate parked + live receipt cleans up parked copy cleanly
    writeFileSync(parkedPath2, receiptText2, { mode: 0o600 });
    restoreParkedStartupReceipt(paths2);
    check(
      "restoreParkedStartupReceipt removes duplicate parked file when service-unit.json is already present",
      existsSync(receiptPath2) && !existsSync(parkedPath2),
    );
  }

  // ---- Helper to test built-CLI reconcile child behavior under a controlled live parent ----
  async function runBoundReconcileUnderParent(opts: {
    label: string;
    useStartupWrapper: boolean;
    nativeMarker: boolean;
    preparedRestart: boolean;
  }): Promise<{ code: number | null; signal: NodeJS.Signals | null; output: string; elapsedMs: number; receiptPresentAfter: boolean }> {
    const dir = join(root, opts.label);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const env = cleanBaseEnv(dir);
    writeSeedState(env.XDG_CONFIG_HOME!, version);
    const nativeBin = join(dir, "native");
    mkdirSync(nativeBin, { mode: 0o700 });
    env.PATH = `${nativeBin}:/usr/local/bin:/usr/bin:/bin`;

    const paths = daemonPaths(env, env.COTAL_HOME!);
    mkdirSync(paths.state, { recursive: true, mode: 0o700 });
    const unitDir = join(env.XDG_CONFIG_HOME!, "systemd", "user");
    mkdirSync(unitDir, { recursive: true, mode: 0o700 });
    const unitPath = join(unitDir, "cotal-daemon.service");
    const unitBytes = [
      "[Unit]",
      "Description=Cotal machine daemon",
      "",
      "[Service]",
      "Type=notify",
      "NotifyAccess=all",
      "TimeoutStartSec=60",
      `Environment=PATH="${env.PATH}"`,
      "Environment=COTAL_DAEMON_NATIVE_SERVICE=1",
      `ExecStart="${process.execPath}" "${cli}" "daemon" "serve"`,
      "Restart=always",
      "",
    ].join("\n");
    writeFileSync(unitPath, unitBytes, { mode: 0o600 });
    const receiptFile = join(paths.state, "service-unit.json");
    writeFileSync(
      receiptFile,
      JSON.stringify({
        v: 1,
        mechanism: "systemd-user",
        unit: "cotal-daemon.service",
        unitPath,
        unitSha256: createHash("sha256").update(unitBytes).digest("hex"),
        installedAt: new Date().toISOString(),
      }),
      { mode: 0o600 },
    );

    writeFileSync(
      join(nativeBin, "systemctl"),
      `#!${process.execPath}
const args = process.argv.slice(2);
if (args.join(" ") === "--user show-environment") {
  console.log(${JSON.stringify(`XDG_CONFIG_HOME=${env.XDG_CONFIG_HOME}`)});
  process.exit(0);
}
if (args.some(a => a.includes("UnitFileState"))) {
  console.log("disabled");
  process.exit(0);
}
process.exit(0);
`,
      { mode: 0o700 },
    );

    const workspaceHref = new URL("../../packages/workspace/dist/index.js", import.meta.url).href;
    const startupRecoveryHref = new URL("../dist/daemon/startup-recovery.js", import.meta.url).href;
    const parentDriver = join(dir, "parent-driver.mjs");
    writeFileSync(
      parentDriver,
      `import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
const { claimUpdateClosureAccess, updateClosureChildEnv, updateClosureOwner, writeUpdateRecovery } = await import(${JSON.stringify(workspaceHref)});
const { withNativeStartupRecoveryReconcile } = await import(${JSON.stringify(startupRecoveryHref)});
const snapshot = join(process.env.XDG_CONFIG_HOME, "cotal", ".update-snapshot-cell");
mkdirSync(snapshot, { recursive: true, mode: 0o700 });
const release = claimUpdateClosureAccess();
writeUpdateRecovery({
  previous: ${JSON.stringify(version)},
  target: ${JSON.stringify(version)},
  installed: ${JSON.stringify(version)},
  phase: "restoring",
  reason: "interrupted update test",
  owner: updateClosureOwner(),
  preparedRestart: ${JSON.stringify(opts.preparedRestart)},
  snapshot,
});
const childEnv = {
  ...updateClosureChildEnv(process.env),
  COTAL_UPDATE_TARGET_VERSION: ${JSON.stringify(version)},
  COTAL_UPDATE_PARENT: String(process.pid),
  COTAL_ALLOW_CHECKOUT_SEED: "1",
  COTAL_SKIP_CONNECTOR_SEED: "1",
};
const runChild = async () => {
  const child = spawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(cli)}, "update"], {
    cwd: ${JSON.stringify(dir)},
    env: childEnv,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 30_000,
    killSignal: "SIGKILL",
  });
  child.stdout.on("data", chunk => process.stdout.write(chunk));
  child.stderr.on("data", chunk => process.stderr.write(chunk));
  return await new Promise(resolve => child.once("close", resolve));
};
const code = ${opts.useStartupWrapper ? "await withNativeStartupRecoveryReconcile(runChild)" : "await runChild()"};
release();
process.exit(code ?? 1);
`,
      { mode: 0o600 },
    );

    const parentEnv: NodeJS.ProcessEnv = {
      ...env,
      ...(opts.nativeMarker ? { COTAL_DAEMON_NATIVE_SERVICE: "1" } : {}),
    };
    const started = Date.now();
    const parent = spawn(process.execPath, [parentDriver], {
      cwd: dir,
      env: parentEnv,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 35_000,
      killSignal: "SIGKILL",
    });
    let output = "";
    parent.stdout.on("data", (chunk) => {
      output += String(chunk);
    });
    parent.stderr.on("data", (chunk) => {
      output += String(chunk);
    });
    const exited = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
      parent.once("close", (code, signal) => resolve({ code, signal })),
    );
    return {
      ...exited,
      output,
      elapsedMs: Date.now() - started,
      receiptPresentAfter: existsSync(receiptFile) && !existsSync(startupRecoveryParkedReceiptFile(paths)),
    };
  }

  // ---- Cell 3: Built-CLI reconcile child under native `daemon serve` startup recovery succeeds for BOTH preparedRestart: true and false ----
  if (!liveOwnerOnly) {
    const resPrepared = await runBoundReconcileUnderParent({
      label: "cell3a-native-prepared",
      useStartupWrapper: true,
      nativeMarker: true,
      preparedRestart: true,
    });
    check("native daemon serve startup-recovery child with preparedRestart: true exits 0 and restores service-unit.json", resPrepared.code === 0 && resPrepared.receiptPresentAfter, resPrepared);
    check(
      "native daemon serve startup-recovery child with preparedRestart: true verifies daemon lifetime continuity and skips waitForInstalledDaemonGeneration",
      resPrepared.output.includes("hosted Manager continuity: daemon lifetime proves no live host") &&
        !resPrepared.output.includes("waiting up to 120s for Cotal") &&
        !resPrepared.output.includes("cotal-daemon.service: service is disabled"),
      resPrepared.output,
    );

    const resDeferred = await runBoundReconcileUnderParent({
      label: "cell3b-native-deferred",
      useStartupWrapper: true,
      nativeMarker: true,
      preparedRestart: false,
    });
    check("native daemon serve startup-recovery child with deferred admission exits 0 and restores service-unit.json", resDeferred.code === 0 && resDeferred.receiptPresentAfter, resDeferred);
    check(
      "native daemon serve startup-recovery child with deferred admission skips waitForInstalledDaemonGeneration",
      !resDeferred.output.includes("waiting up to 120s for Cotal") &&
        !resDeferred.output.includes("cotal-daemon.service: service is disabled"),
      resDeferred.output,
    );
  }

  // ---- Cell 4: Built-CLI reconcile child under foreground `daemon serve` parent keeps wait ----
  if (!liveOwnerOnly) {
    const res = await runBoundReconcileUnderParent({
      label: "cell4-foreground-serve",
      useStartupWrapper: true,
      nativeMarker: false,
      preparedRestart: true,
    });
    check("foreground daemon serve child exits 0", res.code === 0 && res.receiptPresentAfter, res);
    check(
      "foreground daemon serve child still runs waitForInstalledDaemonGeneration",
      res.output.includes("hosted Manager continuity: daemon lifetime proves no live host") &&
        res.output.includes("waiting up to 120s for Cotal") &&
        res.output.includes("cotal-daemon.service: service is disabled; not started"),
      res.output,
    );
  }

  // ---- Cell 5: Built-CLI reconcile child under `cotal update` parent (even with native marker) keeps wait ----
  if (!liveOwnerOnly) {
    const res = await runBoundReconcileUnderParent({
      label: "cell5-update-parent",
      useStartupWrapper: false,
      nativeMarker: true,
      preparedRestart: true,
    });
    check("cotal update parent child exits 0", res.code === 0 && res.receiptPresentAfter, res);
    check(
      "cotal update parent child still runs waitForInstalledDaemonGeneration even with native marker",
      res.output.includes("waiting up to 120s for Cotal") &&
        res.output.includes("cotal-daemon.service: service is disabled; not started"),
      res.output,
    );
  }

  // ---- Cell 6: startSystemdDaemonUnit derived 65_000ms timeout, lock suspension across start + wait, and previous-version pin ----
  if (!liveOwnerOnly) {
    const dir = join(root, "cell6-start-recovery");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const env = cleanBaseEnv(dir);
    const savedCotalHome = process.env.COTAL_HOME;
    const savedXdgConfig = process.env.XDG_CONFIG_HOME;
    const savedXdgRuntime = process.env.XDG_RUNTIME_DIR;
    process.env.COTAL_HOME = env.COTAL_HOME;
    process.env.XDG_CONFIG_HOME = env.XDG_CONFIG_HOME;
    process.env.XDG_RUNTIME_DIR = env.XDG_RUNTIME_DIR;

    const paths = daemonPaths(env, env.COTAL_HOME!);
    mkdirSync(paths.state, { recursive: true, mode: 0o700 });
    const snapshot = join(env.XDG_CONFIG_HOME!, "cotal", ".update-snapshot-cell6");
    mkdirSync(snapshot, { recursive: true, mode: 0o700 });

    writeUpdateRecovery({
      previous: "0.182.1",
      target: version,
      installed: version,
      phase: "verified-ready",
      reason: "global replacement in progress",
      owner: { pid: 2_147_483_646, start: "dead-owner-token", nonce: "dead-nonce" },
      preparedRestart: false,
      snapshot,
    });

    const callerClosure = claimSuspendableDaemonClosure();
    const serviceRepairLockPath = join(paths.state, "service-repair.lock");
    const serviceLock = await claimSuspendableServiceRepairLock(serviceRepairLockPath, true);
    let closureFreeDuringStart = false;
    let serviceLockFreeDuringStart = false;
    let closureFreeDuringWaitPoll = false;
    let serviceLockFreeDuringWaitPoll = false;
    let startCallTimeoutMs: number | undefined;
    let currentMainPid = 0;
    let started = false;
    let recoveredDaemon: Awaited<ReturnType<typeof serveDaemon>> | undefined;

    try {
      const fakeRun: NativeRun = (_file, args, _runEnv, timeoutMs): NativeResult => {
        if (args.includes("start")) {
          started = true;
          startCallTimeoutMs = timeoutMs;
          closureFreeDuringStart = inspectLock(join(env.COTAL_HOME!, ".update-closure.lock")).state === "absent";
          serviceLockFreeDuringStart = inspectLock(serviceRepairLockPath).state === "absent";
          clearUpdateRecovery();
          setTimeout(() => {
            void serveDaemon({
              paths,
              version: "0.182.1",
              sessionDir: paths.state,
            }).then((srv) => {
              recoveredDaemon = srv;
              currentMainPid = process.pid;
            });
          }, 90);
          return {
            status: 1,
            stdout: "",
            detail: "Job for cotal-daemon.service failed because the control process exited with error code.",
          };
        }
        if (args.includes("show")) {
          if (started) {
            closureFreeDuringWaitPoll = inspectLock(join(env.COTAL_HOME!, ".update-closure.lock")).state === "absent";
            serviceLockFreeDuringWaitPoll = inspectLock(serviceRepairLockPath).state === "absent";
          }
          return {
            status: 0,
            stdout: `ActiveState=${currentMainPid > 0 ? "active" : "activating"}\nMainPID=${currentMainPid}\n`,
            detail: "",
          };
        }
        return { status: 0, stdout: "", detail: "" };
      };

      const outcome = await startSystemdDaemonUnit(paths, undefined, "cotal-daemon.service", {
        run: fakeRun,
        refusalStyle: "daemon-restart",
        serviceEnv: env,
        homeDir: env.COTAL_HOME!,
        lookupOwner: () => undefined,
        suspendServiceLock: serviceLock.suspend,
        waitMs: 10_000,
        pollMs: 40,
        birth: processBirth,
      });

      check("startSystemdDaemonUnit passes derived 65_000 ms timeout to systemctl start", startCallTimeoutMs === 65_000, startCallTimeoutMs);
      check("suspends .update-closure.lock during systemctl start", closureFreeDuringStart);
      check("suspends service-repair.lock during systemctl start", serviceLockFreeDuringStart);
      check("keeps .update-closure.lock suspended across the post-start recovery wait loop", closureFreeDuringWaitPoll);
      check("keeps service-repair.lock suspended across the post-start recovery wait loop", serviceLockFreeDuringWaitPoll);
      check(
        "reacquires both .update-closure.lock and service-repair.lock before returning",
        inspectLock(join(env.COTAL_HOME!, ".update-closure.lock")).state === "active" &&
          inspectLock(serviceRepairLockPath).state === "active",
      );
      check("returns recoveredVersion === previous ('0.182.1')", outcome.recoveredVersion === "0.182.1", outcome);
      check("readUpdateRecovery() is undefined after recovery", readUpdateRecovery() === undefined);
      const reply = await queryDaemon({ paths, timeoutMs: 2_000 });
      check("restored daemon answers daemon.sock at previous version", reply.ok && reply.result.version === "0.182.1", reply);
    } finally {
      serviceLock.release();
      callerClosure.release();
      await recoveredDaemon?.close();
      if (savedCotalHome === undefined) delete process.env.COTAL_HOME;
      else process.env.COTAL_HOME = savedCotalHome;
      if (savedXdgConfig === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = savedXdgConfig;
      if (savedXdgRuntime === undefined) delete process.env.XDG_RUNTIME_DIR;
      else process.env.XDG_RUNTIME_DIR = savedXdgRuntime;
    }
  }

  // ---- Cell 7: Refusal surface preservation across unit-control and daemon-restart styles + wrong-version rejection ----
  if (!liveOwnerOnly) {
    const dir = join(root, "cell7-refusals");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const env = cleanBaseEnv(dir);
    const savedCotalHome = process.env.COTAL_HOME;
    const savedXdgConfig = process.env.XDG_CONFIG_HOME;
    const savedXdgRuntime = process.env.XDG_RUNTIME_DIR;
    process.env.COTAL_HOME = env.COTAL_HOME;
    process.env.XDG_CONFIG_HOME = env.XDG_CONFIG_HOME;
    process.env.XDG_RUNTIME_DIR = env.XDG_RUNTIME_DIR;

    const paths = daemonPaths(env, env.COTAL_HOME!);
    mkdirSync(paths.state, { recursive: true, mode: 0o700 });
    const snapshot = join(env.XDG_CONFIG_HOME!, "cotal", ".update-snapshot-cell7");
    mkdirSync(snapshot, { recursive: true, mode: 0o700 });
    const detail = "owned native start denied";
    const expectedRestartMessage = `the native daemon start did not confirm completion (${detail}); it was not retried`;
    const expectedControlMessage = "the native start request did not confirm completion; it was not retried";

    try {
      const cases: Array<{
        name: string;
        setup: () => void;
        onStart?: () => void;
        lookupOwner?: (pid: number) => string | undefined;
      }> = [
        {
          name: "no update-recovery.json before start",
          setup: () => {
            rmSync(join(env.COTAL_HOME!, "update-recovery.json"), { force: true });
          },
        },
        {
          name: "raw null tombstone already present before start",
          setup: () => {
            clearUpdateRecovery();
          },
        },
        {
          name: "paused phase before start",
          setup: () => {
            writeUpdateRecovery({
              previous: "0.182.1",
              target: version,
              installed: version,
              phase: "paused",
              reason: "paused",
              owner: { pid: 999999, start: "dead", nonce: "n1" },
              snapshot,
            });
          },
          onStart: () => clearUpdateRecovery(),
        },
        {
          name: "live restoring owner before start",
          setup: () => {
            writeUpdateRecovery({
              previous: "0.182.1",
              target: version,
              installed: version,
              phase: "restoring",
              reason: "active updater",
              owner: { pid: process.pid, start: processStartToken(process.pid)!, nonce: "n2" },
              snapshot,
            });
          },
          onStart: () => clearUpdateRecovery(),
          lookupOwner: (pid) => processStartToken(pid),
        },
        {
          name: "restorable before start, but post-start record is paused instead of null tombstone",
          setup: () => {
            writeUpdateRecovery({
              previous: "0.182.1",
              target: version,
              installed: version,
              phase: "replacing",
              reason: "interrupted",
              owner: { pid: 999998, start: "dead", nonce: "n3" },
              snapshot,
            });
          },
          onStart: () => {
            writeUpdateRecovery({
              previous: "0.182.1",
              target: version,
              installed: version,
              phase: "paused",
              reason: "interrupted update restore failed",
              owner: { pid: 999998, start: "dead", nonce: "n3" },
              snapshot,
            });
          },
        },
        {
          name: "restorable before start, but update-recovery.json was unlinked instead of null tombstone",
          setup: () => {
            writeUpdateRecovery({
              previous: "0.182.1",
              target: version,
              installed: version,
              phase: "verified-ready",
              reason: "interrupted",
              owner: { pid: 999997, start: "dead", nonce: "n4" },
              snapshot,
            });
          },
          onStart: () => {
            rmSync(join(env.COTAL_HOME!, "update-recovery.json"), { force: true });
          },
        },
      ];

      for (const cell of cases) {
        for (const style of ["daemon-restart", "unit-control"] as const) {
          cell.setup();
          let showPollsAfterStart = 0;
          let started = false;
          const fakeRun: NativeRun = (_file, args): NativeResult => {
            if (args.includes("start")) {
              started = true;
              cell.onStart?.();
              return { status: 1, stdout: "", detail };
            }
            if (started && args.includes("show")) showPollsAfterStart++;
            return { status: 0, stdout: "ActiveState=inactive\nMainPID=0\n", detail: "" };
          };
          let caught: unknown;
          try {
            await startSystemdDaemonUnit(paths, undefined, "cotal-daemon.service", {
              run: fakeRun,
              refusalStyle: style,
              serviceEnv: env,
              homeDir: env.COTAL_HOME!,
              lookupOwner: cell.lookupOwner ?? (() => undefined),
              waitMs: 400,
              pollMs: 40,
            });
          } catch (error) {
            caught = error;
          }
          if (style === "daemon-restart") {
            check(
              `daemon-restart refusal (${cell.name}): preserves exact message, target, remedy, exit 3 without polling`,
              caught instanceof CommandFailure &&
                caught.outcome === "unknown" &&
                caught.code === "OPERATION_UNKNOWN" &&
                exitCode(caught.outcome, caught.code) === 3 &&
                caught.message === expectedRestartMessage &&
                JSON.stringify(caught.target) === JSON.stringify({ unit: "cotal-daemon.service" }) &&
                caught.remedy === "correct the native service error, then run `cotal daemon start`" &&
                showPollsAfterStart === 0,
              { caught, showPollsAfterStart },
            );
          } else {
            check(
              `unit-control refusal (${cell.name}): preserves exact submitSystemdUnitControl message, target {unit,operation}, no remedy, exit 3`,
              caught instanceof CommandFailure &&
                caught.outcome === "unknown" &&
                caught.code === "OPERATION_UNKNOWN" &&
                exitCode(caught.outcome, caught.code) === 3 &&
                caught.message === expectedControlMessage &&
                JSON.stringify(caught.target) === JSON.stringify({ unit: "cotal-daemon.service", operation: "start" }) &&
                caught.remedy === undefined &&
                showPollsAfterStart === 0,
              { caught, showPollsAfterStart },
            );
          }
        }
      }

      // Timeout/signal under unit-control still maps to OPERATION_UNKNOWN exit 3 (never exit 2)
      rmSync(join(env.COTAL_HOME!, "update-recovery.json"), { force: true });
      let timeoutCaught: unknown;
      try {
        await startSystemdDaemonUnit(paths, undefined, "cotal-daemon.service", {
          run: () => {
            throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", "systemctl timed out after 65 s", {
              native: { code: "ETIMEDOUT" },
            });
          },
          refusalStyle: "unit-control",
          serviceEnv: env,
          homeDir: env.COTAL_HOME!,
        });
      } catch (error) {
        timeoutCaught = error;
      }
      check(
        "unit-control timeout preserves OPERATION_UNKNOWN exit 3 (never changes exit status to 2)",
        timeoutCaught instanceof CommandFailure &&
          timeoutCaught.outcome === "unknown" &&
          timeoutCaught.code === "OPERATION_UNKNOWN" &&
          exitCode(timeoutCaught.outcome, timeoutCaught.code) === 3 &&
          timeoutCaught.message === expectedControlMessage &&
          JSON.stringify(timeoutCaught.target) === JSON.stringify({ unit: "cotal-daemon.service", operation: "start" }) &&
          timeoutCaught.remedy === undefined,
        timeoutCaught,
      );

      // Wrong-version daemon after proven tombstone is rejected (never accepted)
      writeUpdateRecovery({
        previous: "0.182.1",
        target: version,
        installed: version,
        phase: "verified-ready",
        reason: "interrupted",
        owner: { pid: 999996, start: "dead", nonce: "n5" },
        snapshot,
      });
      let wrongDaemon: Awaited<ReturnType<typeof serveDaemon>> | undefined;
      let wrongPid = 0;
      let wrongCaught: unknown;
      try {
        await startSystemdDaemonUnit(paths, undefined, "cotal-daemon.service", {
          run: (_file, args) => {
            if (args.includes("start")) {
              clearUpdateRecovery();
              setTimeout(() => {
                void serveDaemon({ paths, version: "0.999.0", sessionDir: paths.state }).then((srv) => {
                  wrongDaemon = srv;
                  wrongPid = process.pid;
                });
              }, 20);
              return { status: 1, stdout: "", detail };
            }
            return { status: 0, stdout: `ActiveState=${wrongPid > 0 ? "active" : "activating"}\nMainPID=${wrongPid}\n`, detail: "" };
          },
          refusalStyle: "daemon-restart",
          serviceEnv: env,
          homeDir: env.COTAL_HOME!,
          lookupOwner: () => undefined,
          waitMs: 350,
          pollMs: 40,
          birth: processBirth,
        });
      } catch (error) {
        wrongCaught = error;
      } finally {
        await wrongDaemon?.close();
      }
      check(
        "startSystemdDaemonUnit rejects a post-recovery daemon answering at a version other than record.previous",
        wrongCaught instanceof CommandFailure &&
          wrongCaught.outcome === "unknown" &&
          wrongCaught.code === "OPERATION_UNKNOWN",
        wrongCaught,
      );
    } finally {
      if (savedCotalHome === undefined) delete process.env.COTAL_HOME;
      else process.env.COTAL_HOME = savedCotalHome;
      if (savedXdgConfig === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = savedXdgConfig;
      if (savedXdgRuntime === undefined) delete process.env.XDG_RUNTIME_DIR;
      else process.env.XDG_RUNTIME_DIR = savedXdgRuntime;
    }
  }

  // ---- Cell 8: Race-free bounded, announced lock re-acquisition and failure handling ----
  if (!liveOwnerOnly) {
    // (a) Closure re-acquire acquires directly with waitMs: 0 (no 300s claim(true) race), and converts failure into clean CommandFailure refusal
    let acquireCallsA = 0;
    const closureScopeA = claimSuspendableDaemonClosure({
      env: {},
      lockFile: "/nonexistent/closure.lock",
      inspect: () => ({ state: "absent" }),
      readRecovery: () => undefined,
      claim: () => () => {},
      acquire: async (_path, opts) => {
        acquireCallsA++;
        if (opts?.waitMs !== 0) throw new Error(`expected waitMs: 0, received ${opts?.waitMs}`);
        throw new Error("closure lock simulated error");
      },
    });
    let reacquireErrA: unknown;
    try {
      await closureScopeA.suspend(async () => "ok", () => 1_250);
    } catch (error) {
      reacquireErrA = error;
    } finally {
      closureScopeA.release();
    }
    check(
      "closure re-acquire calls acquireLockAsync with waitMs: 0 instead of 300s claim(true)",
      acquireCallsA === 1,
      acquireCallsA,
    );
    check(
      "closure re-acquire failure after inner success throws DEPENDENCY_UNAVAILABLE refusal with remedy and safe release()",
      reacquireErrA instanceof CommandFailure &&
        reacquireErrA.outcome === "refused" &&
        reacquireErrA.code === "DEPENDENCY_UNAVAILABLE" &&
        reacquireErrA.message.includes("could not reacquire the Cotal update closure lock") &&
        typeof reacquireErrA.remedy === "string" &&
        reacquireErrA.remedy.length > 0,
      reacquireErrA,
    );

    // (a2) Race between inspect("absent") and acquire(): if another writer grabs the lock or writes an interrupted recovery record in between, re-acquire stays bounded or releases and refuses
    let raceInspectCalls = 0;
    let releasedAfterPostAcquireCheck = false;
    const postAcquireScope = claimSuspendableDaemonClosure({
      env: {},
      lockFile: "/nonexistent/closure.lock",
      inspect: () => ({ state: "absent" }),
      readRecovery: () => {
        raceInspectCalls++;
        // First read before acquire sees undefined; second read immediately after acquire sees paused record!
        if (raceInspectCalls >= 2) {
          return {
            v: 1,
            previous: "0.184.0",
            target: "0.184.1",
            installed: "0.184.0",
            phase: "paused",
            reason: "interrupted update",
            recordedAt: new Date().toISOString(),
          };
        }
        return undefined;
      },
      claim: () => () => {},
      acquire: async () => ({
        nonce: "post-check-nonce",
        release() {
          releasedAfterPostAcquireCheck = true;
        },
      }),
    });
    let postAcquireErr: unknown;
    try {
      await postAcquireScope.suspend(async () => "ok", () => 1_000);
    } catch (error) {
      postAcquireErr = error;
    } finally {
      postAcquireScope.release();
    }
    check(
      "closure re-acquire re-checks readUpdateRecovery after acquiring lock, releases held lock, and refuses interrupted update",
      releasedAfterPostAcquireCheck &&
        postAcquireErr instanceof CommandFailure &&
        postAcquireErr.message.includes("an interrupted update needs restoration; run `cotal update --self`"),
      { releasedAfterPostAcquireCheck, postAcquireErr },
    );

    // (a3) Active updater branch announces `waiting for a Cotal update to finish` and respects bounded budget
    const origErrA3 = console.error;
    const updaterLines: string[] = [];
    console.error = (...args: unknown[]) => {
      updaterLines.push(args.map(String).join(" "));
    };
    try {
      const updaterScope = claimSuspendableDaemonClosure({
        env: {},
        lockFile: "/nonexistent/closure.lock",
        inspect: () => ({
          state: "active",
          owner: { pid: 88888, start: "start-88888", nonce: "upd-nonce", ts: Date.now() },
        }),
        readRecovery: () => ({
          v: 1,
          previous: "0.184.0",
          target: "0.184.1",
          installed: "0.184.1",
          phase: "replacing",
          owner: { pid: 88888, start: "start-88888", nonce: "upd-nonce" },
          reason: "updating",
          recordedAt: new Date().toISOString(),
        }),
        claim: () => () => {},
      });
      let updaterErr: unknown;
      try {
        await updaterScope.suspend(async () => "ok", () => 300);
      } catch (error) {
        updaterErr = error;
      } finally {
        updaterScope.release();
      }
      check(
        "active updater contention announces 'waiting for a Cotal update to finish' and fails within remaining budget",
        updaterLines.includes("waiting for a Cotal update to finish") &&
          updaterErr instanceof CommandFailure &&
          updaterErr.message.includes("Cotal update did not finish within"),
        { updaterLines, updaterErr },
      );
    } finally {
      console.error = origErrA3;
    }

    // (b) Closure re-acquire fails after inner fn() threw -> original refusal is preserved and scope.release() never throws TypeError
    const primaryFailure = new CommandFailure("unknown", "OPERATION_UNKNOWN", "primary start failure");
    const closureScopeB = claimSuspendableDaemonClosure({
      env: {},
      lockFile: "/nonexistent/closure.lock",
      inspect: () => ({ state: "absent" }),
      readRecovery: () => undefined,
      claim: () => () => {},
      acquire: async () => {
        throw new Error("closure lock wedged");
      },
    });
    let caughtB: unknown;
    let releaseThrewB = false;
    try {
      try {
        await closureScopeB.suspend(async () => {
          throw primaryFailure;
        }, () => 500);
      } finally {
        try {
          closureScopeB.release();
        } catch {
          releaseThrewB = true;
        }
      }
    } catch (error) {
      caughtB = error;
    }
    check(
      "closure re-acquire failure after inner throw preserves primary refusal without TypeError on release()",
      caughtB === primaryFailure && !releaseThrewB,
      { caughtB, releaseThrewB },
    );

    // (c) Real contended .update-closure.lock re-acquire announces wait on stderr and enforces short remaining budget instead of blocking 300s
    const dir8c = join(root, "cell8c-contended-closure");
    mkdirSync(dir8c, { recursive: true, mode: 0o700 });
    const savedCotalHome8 = process.env.COTAL_HOME;
    process.env.COTAL_HOME = dir8c;
    const origConsoleError = console.error;
    const announcedLines: string[] = [];
    console.error = (...args: unknown[]) => {
      announcedLines.push(args.map(String).join(" "));
    };
    let foreignChild: ReturnType<typeof spawn> | undefined;
    try {
      const realScope = claimSuspendableDaemonClosure();
      let contendedErr: unknown;
      const contendedStart = Date.now();
      try {
        await realScope.suspend(
          async () => {
            // Spawn a separate process holding .update-closure.lock for >1.5s while suspended
            const workspaceHref = new URL("../../packages/workspace/dist/index.js", import.meta.url).href;
            foreignChild = spawn(
              process.execPath,
              [
                "--input-type=module",
                "-e",
                `const { acquireLock } = await import(${JSON.stringify(workspaceHref)});
                 const lock = acquireLock(${JSON.stringify(join(dir8c, ".update-closure.lock"))}, { waitMs: 1000 });
                 process.stdout.write("HELD\\n");
                 setTimeout(() => { lock.release(); process.exit(0); }, 4000);`,
              ],
              {
                cwd: dir8c,
                env: cleanBaseEnv(dir8c),
                stdio: ["ignore", "pipe", "pipe"],
                timeout: 10_000,
                killSignal: "SIGKILL",
              },
            );
            await new Promise<void>((resolve, reject) => {
              foreignChild!.once("error", reject);
              foreignChild!.stdout!.on("data", (chunk) => {
                if (String(chunk).includes("HELD")) resolve();
              });
            });
            return "ok";
          },
          () => 1_250,
        );
      } catch (error) {
        contendedErr = error;
      } finally {
        realScope.release();
      }
      const contendedElapsed = Date.now() - contendedStart;
      check(
        "contended .update-closure.lock re-acquire announces writer wait on stderr and fails within remaining budget (<4s, never 300s)",
        contendedErr instanceof CommandFailure &&
          contendedErr.code === "DEPENDENCY_UNAVAILABLE" &&
          contendedElapsed >= 1_000 &&
          contendedElapsed < 4_000 &&
          announcedLines.some((line) => line.includes("waiting for another cotal command")),
        { contendedErr, contendedElapsed, announcedLines },
      );
    } finally {
      console.error = origConsoleError;
      if (foreignChild) await killAndAwaitExit(foreignChild, "SIGKILL");
      if (savedCotalHome8 === undefined) delete process.env.COTAL_HOME;
      else process.env.COTAL_HOME = savedCotalHome8;
    }

    // (d) Contended service-repair.lock re-acquire announces wait on stderr, respects remaining budget, and converts timeout into clean CommandFailure refusal
    const serviceLockFile = join(root, "contended-service-repair.lock");
    const origErr8d = console.error;
    const serviceAnnouncements: string[] = [];
    console.error = (...args: unknown[]) => {
      serviceAnnouncements.push(args.map(String).join(" "));
    };
    let foreignServiceChild: ReturnType<typeof spawn> | undefined;
    try {
      const serviceScope = await claimSuspendableServiceRepairLock(serviceLockFile, true);
      let serviceReacquireErr: unknown;
      const serviceStart = Date.now();
      try {
        await serviceScope.suspend(
          async () => {
            const workspaceHref = new URL("../../packages/workspace/dist/index.js", import.meta.url).href;
            foreignServiceChild = spawn(
              process.execPath,
              [
                "--input-type=module",
                "-e",
                `const { acquireLock } = await import(${JSON.stringify(workspaceHref)});
                 const lock = acquireLock(${JSON.stringify(serviceLockFile)}, { waitMs: 1000 });
                 process.stdout.write("HELD\\n");
                 setTimeout(() => { lock.release(); process.exit(0); }, 4000);`,
              ],
              {
                cwd: root,
                env: cleanBaseEnv(root),
                stdio: ["ignore", "pipe", "pipe"],
                timeout: 10_000,
                killSignal: "SIGKILL",
              },
            );
            await new Promise<void>((resolve, reject) => {
              foreignServiceChild!.once("error", reject);
              foreignServiceChild!.stdout!.on("data", (chunk) => {
                if (String(chunk).includes("HELD")) resolve();
              });
            });
            return "ok";
          },
          () => 450,
        );
      } catch (error) {
        serviceReacquireErr = error;
      } finally {
        serviceScope.release();
      }
      const serviceElapsed = Date.now() - serviceStart;
      check(
        "service-repair.lock re-acquire announces wait, bounds waitMs to remaining budget (<3s, never 300s), and throws DEPENDENCY_UNAVAILABLE with remedy",
        serviceReacquireErr instanceof CommandFailure &&
          serviceReacquireErr.outcome === "refused" &&
          serviceReacquireErr.code === "DEPENDENCY_UNAVAILABLE" &&
          serviceReacquireErr.message.includes("could not reacquire the daemon service lock") &&
          typeof serviceReacquireErr.remedy === "string" &&
          serviceReacquireErr.remedy.length > 0 &&
          serviceAnnouncements.includes("waiting for another daemon service operation to finish") &&
          serviceElapsed < 3_000,
        { serviceReacquireErr, serviceElapsed, serviceAnnouncements },
      );
    } finally {
      console.error = origErr8d;
      if (foreignServiceChild) await killAndAwaitExit(foreignServiceChild, "SIGKILL");
      rmSync(serviceLockFile, { force: true });
    }
  }

  // ---- Cell 9: Built-CLI `cotal daemon start --json` recovery + exact refusal JSON shape ----
  if (!liveOwnerOnly) {
    const dir = join(root, "cell9-cli-start");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const env = cleanBaseEnv(dir);
    const nativeBin = join(dir, "native");
    mkdirSync(nativeBin, { mode: 0o700 });
    env.PATH = `${nativeBin}:/usr/local/bin:/usr/bin:/bin`;
    env.COTAL_SKIP_CONNECTOR_SEED = "1";
    env.COTAL_NO_UPDATE_CHECK = "1";

    const paths = daemonPaths(env, env.COTAL_HOME!);
    mkdirSync(paths.state, { recursive: true, mode: 0o700 });
    const snapshot = join(env.XDG_CONFIG_HOME!, "cotal", ".update-snapshot-cell9");
    mkdirSync(snapshot, { recursive: true, mode: 0o700 });

    const savedCotalHome = process.env.COTAL_HOME;
    const savedXdgConfig = process.env.XDG_CONFIG_HOME;
    process.env.COTAL_HOME = env.COTAL_HOME;
    process.env.XDG_CONFIG_HOME = env.XDG_CONFIG_HOME;
    try {
      writeUpdateRecovery({
        previous: version,
        target: version,
        installed: version,
        phase: "replacing",
        reason: "global replacement in progress",
        owner: { pid: 2_147_483_645, start: "dead-token", nonce: "dead-cell9" },
        snapshot,
      });
    } finally {
      if (savedCotalHome === undefined) delete process.env.COTAL_HOME;
      else process.env.COTAL_HOME = savedCotalHome;
      if (savedXdgConfig === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = savedXdgConfig;
    }

    const unitDir = join(env.XDG_CONFIG_HOME!, "systemd", "user");
    mkdirSync(unitDir, { recursive: true, mode: 0o700 });
    const unitPath = join(unitDir, "cotal-daemon.service");
    const unitBytes = [
      "[Unit]",
      "Description=Cotal machine daemon",
      "",
      "[Service]",
      "Type=notify",
      "NotifyAccess=all",
      "TimeoutStartSec=60",
      `Environment=PATH="${env.PATH}"`,
      "Environment=COTAL_DAEMON_NATIVE_SERVICE=1",
      `ExecStart="${process.execPath}" "${cli}" "daemon" "serve"`,
      "Restart=always",
      "",
    ].join("\n");
    writeFileSync(unitPath, unitBytes, { mode: 0o600 });
    const installedAt = new Date().toISOString();
    writeFileSync(
      join(paths.state, "service-unit.json"),
      JSON.stringify({
        v: 1,
        mechanism: "systemd-user",
        unit: "cotal-daemon.service",
        unitPath,
        unitSha256: createHash("sha256").update(unitBytes).digest("hex"),
        installedAt,
      }),
      { mode: 0o600 },
    );

    let replacement: ReturnType<typeof spawn> | undefined;
    let lockContender: ReturnType<typeof spawn> | undefined;
    let mainPid = 0;
    let startCalls = 0;
    let serviceRepairLockFreeDuringStart = false;
    let mode: "recover" | "recover-contended-lock" | "fail" = "recover";
    const workspaceHref9 = new URL("../../packages/workspace/dist/index.js", import.meta.url).href;
    const contenderRelease = join(dir, "release-service-lock");
    const control = createServer(async (req, res) => {
      if (req.url === "/start") {
        startCalls++;
        serviceRepairLockFreeDuringStart = inspectLock(join(paths.state, "service-repair.lock")).state === "absent";
        if (mode === "recover" || mode === "recover-contended-lock") {
          writeFileSync(join(env.COTAL_HOME!, "update-recovery.json"), "null\n", { mode: 0o600 });
          if (mode === "recover-contended-lock") {
            lockContender = spawn(
              process.execPath,
              [
                "--input-type=module",
                "-e",
                `const { acquireLock } = await import(${JSON.stringify(workspaceHref9)});
                 const { existsSync } = await import('node:fs');
                 const lock = acquireLock(${JSON.stringify(join(paths.state, "service-repair.lock"))}, { waitMs: 2000 });
                 const timer = setInterval(() => {
                   if (existsSync(${JSON.stringify(contenderRelease)})) { clearInterval(timer); lock.release(); }
                 }, 20);`,
              ],
              { cwd: dir, env, stdio: "ignore", timeout: 15_000, killSignal: "SIGKILL" },
            );
            const deadline = performance.now() + 2500;
            while (performance.now() < deadline && inspectLock(join(paths.state, "service-repair.lock")).state !== "active") await delay(25);
          }
          setTimeout(() => {
            replacement = spawn(process.execPath, [cli, "daemon", "serve"], {
              cwd: dir,
              env,
              stdio: "ignore",
              timeout: 30_000,
              killSignal: "SIGKILL",
            });
            mainPid = replacement.pid ?? 0;
          }, 100);
        }
        res.writeHead(500).end("Job for cotal-daemon.service failed because the control process exited with error code.");
        return;
      }
      if (req.url === "/show") {
        const active = mainPid > 0 ? "active" : "activating";
        res.end(`ActiveState=${active}\nMainPID=${mainPid}\n`);
        return;
      }
      if (req.url === "/unit-file-state") {
        res.end("enabled\n");
        return;
      }
      res.end("ok");
    });
    await new Promise<void>((resolve) => control.listen(0, "127.0.0.1", resolve));
    const port = (control.address() as AddressInfo).port;

    writeFileSync(
      join(nativeBin, "systemctl"),
      `#!${process.execPath}
const args = process.argv.slice(2);
if (args.join(" ") === "--user show-environment") {
  console.log(${JSON.stringify(`XDG_CONFIG_HOME=${env.XDG_CONFIG_HOME}`)});
  process.exit(0);
}
if (args.includes("show") && args.includes("cotal-daemon.service")) {
  const endpoint = args.some(a => a.includes("UnitFileState")) ? "unit-file-state" : "show";
  fetch("http://127.0.0.1:${port}/" + endpoint).then(r => r.text()).then(t => { process.stdout.write(t); process.exit(0); }).catch(() => process.exit(99));
} else if (args.includes("start")) {
  fetch("http://127.0.0.1:${port}/start").then(async r => {
    const text = await r.text();
    if (!r.ok) { process.stderr.write(text + "\\n"); process.exit(1); }
    process.exit(0);
  }).catch(() => process.exit(99));
} else {
  process.exit(0);
}
`,
      { mode: 0o700 },
    );

    try {
      const startCmd = spawn(process.execPath, [cli, "daemon", "start", "--json"], {
        cwd: dir,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 30_000,
        killSignal: "SIGKILL",
      });
      let stdout = "";
      let stderr = "";
      startCmd.stdout.on("data", (b) => {
        stdout += String(b);
      });
      startCmd.stderr.on("data", (b) => {
        stderr += String(b);
      });
      const code1 = await new Promise<number | null>((resolve) => startCmd.once("close", resolve));
      check("built-CLI daemon start succeeds after proven startup recovery restart", code1 === 0, {
        code1,
        stdout,
        stderr,
      });
      const doc1 = JSON.parse(stdout) as { result: Record<string, unknown> };
      check(
        "daemon start --json result keeps exact main keys without adding recoveredVersion to JSON",
        JSON.stringify(Object.keys(doc1.result).sort()) ===
          JSON.stringify(["installedAt", "mechanism", "unit", "unitPath"].sort()),
        doc1.result,
      );
      check("systemctl start was invoked once (never retried)", startCalls === 1, startCalls);
      check("service-repair.lock is suspended during systemctl start when pre-start proof holds", serviceRepairLockFreeDuringStart);
      const answered = await queryDaemon({ paths, timeoutMs: 2_000 });
      check("replacement daemon is live and answering at daemon.sock", answered.ok && answered.result.pid === mainPid, answered);

      if (replacement) {
        await killAndAwaitExit(replacement, "SIGTERM");
        replacement = undefined;
        mainPid = 0;
      }

      // A killed recovery leaves a restoring record. The next start must release the service
      // lock during recovery and announce contention when it takes the lock back.
      mode = "recover-contended-lock";
      const killedRecovery = spawnSync(process.execPath, ["--input-type=module", "-e", `
        const { processStartToken, writeUpdateRecovery } = await import(${JSON.stringify(workspaceHref9)});
        const version = ${JSON.stringify(version)};
        writeUpdateRecovery({ previous: version, target: version, installed: version, phase: "restoring",
          reason: "restoring the previous installation",
          owner: { pid: process.pid, start: processStartToken(process.pid), nonce: "killed-owner" },
          snapshot: ${JSON.stringify(snapshot)} });
        process.kill(process.pid, "SIGKILL");
      `], { cwd: dir, env, encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL" });
      check("killed recovery leaves a restoring record with a dead owner", killedRecovery.signal === "SIGKILL" &&
        JSON.parse(readFileSync(join(env.COTAL_HOME!, "update-recovery.json"), "utf8")).phase === "restoring", killedRecovery.stderr);
      const contendedStarted = performance.now();
      const contendedCliCmd = spawn(process.execPath, [cli, "daemon", "start", "--json"], {
        cwd: dir,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 30_000,
        killSignal: "SIGKILL",
      });
      let contendedCliOut = "";
      let contendedCliErr = "";
      contendedCliCmd.stdout.on("data", (b) => {
        contendedCliOut += String(b);
      });
      contendedCliCmd.stderr.on("data", (b) => {
        contendedCliErr += String(b);
        if (contendedCliErr.includes("waiting for another daemon service operation to finish")) writeFileSync(contenderRelease, "1");
      });
      const contendedCliCode = await new Promise<number | null>((resolve) => contendedCliCmd.once("close", resolve));
      check(
        "daemon start after a killed recovery releases the service lock and announces one bounded wait on reacquisition",
        contendedCliCode === 0 && serviceRepairLockFreeDuringStart && performance.now() - contendedStarted < 30_000 &&
          contendedCliErr.split("waiting for another daemon service operation to finish").length === 2,
        { contendedCliCode, contendedCliOut, contendedCliErr, serviceRepairLockFreeDuringStart, elapsed: performance.now() - contendedStarted },
      );
      if (lockContender) {
        await killAndAwaitExit(lockContender, "SIGKILL");
        lockContender = undefined;
      }
      if (replacement) {
        await killAndAwaitExit(replacement, "SIGTERM");
        replacement = undefined;
        mainPid = 0;
      }

      // Now verify non-recovery failure keeps main's exact JSON shape and exit 3
      mode = "fail";
      rmSync(join(env.COTAL_HOME!, "update-recovery.json"), { force: true });
      const failCmd = spawn(process.execPath, [cli, "daemon", "start", "--json"], {
        cwd: dir,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 30_000,
        killSignal: "SIGKILL",
      });
      let failOut = "";
      failCmd.stdout.on("data", (b) => {
        failOut += String(b);
      });
      const code2 = await new Promise<number | null>((resolve) => failCmd.once("close", resolve));
      const doc2 = JSON.parse(failOut) as {
        outcome: string;
        target: unknown;
        error?: { code: string; message: string; remedy?: string };
      };
      check(
        "built-CLI daemon start --json failure keeps main's exact exit 3, message, target null, and no remedy",
        code2 === 3 &&
          doc2.outcome === "unknown" &&
          doc2.target === null &&
          doc2.error?.code === "OPERATION_UNKNOWN" &&
          doc2.error?.message ===
            "the native start request did not confirm completion; it was not retried Automatic start is on again, and the service did not start. Run `cotal daemon start` again." &&
          doc2.error?.remedy === undefined,
        { code2, doc2 },
      );
    } finally {
      if (lockContender) {
        await killAndAwaitExit(lockContender, "SIGKILL");
      }
      if (replacement) {
        await killAndAwaitExit(replacement, "SIGTERM");
      }
      await new Promise<void>((resolve) => control.close(() => resolve()));
    }
  }

  // ---- Cell 10: Built-CLI `cotal daemon setup --json` PATH-refresh (>30s start + recovery to previous), version-mismatch restart truthful report, and refreshServiceForApplication ----
  if (!liveOwnerOnly) {
    const idpServer = createServer((_req, res) => {
      res.writeHead(404).end("{}");
    });
    await new Promise<void>((resolve) => idpServer.listen(0, "127.0.0.1", resolve));
    const idp = `http://127.0.0.1:${(idpServer.address() as AddressInfo).port}/api/auth`;

    async function runSetupRecoveryScenario(opts: {
      name: string;
      mode: "path-refresh-32s" | "version-mismatch" | "version-mismatch-then-path-refresh" | "desktop-app-refresh";
    }): Promise<void> {
      const dir = join(root, opts.name);
      const home = join(dir, "home");
      const cotalHome = join(dir, "cotal");
      const config = join(dir, "config");
      const runtime = join(dir, "rt");
      const native = join(dir, "native");
      const extraBin = join(dir, "extra-bin");
      const scratch = join(dir, "tmp");
      for (const p of [home, cotalHome, config, runtime, native, extraBin, scratch]) {
        mkdirSync(p, { recursive: true, mode: 0o700 });
      }
      writeFileSync(join(extraBin, "claude"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
      const basePath = [...new Set([native, ...(process.env.PATH ?? "").split(":").filter(isAbsolute)])].join(":");
      const env: NodeJS.ProcessEnv = {
        PATH: `${extraBin}:${basePath}`,
        HOME: home,
        USER: "smoke",
        LOGNAME: "smoke",
        XDG_CONFIG_HOME: config,
        XDG_DATA_HOME: join(dir, "data"),
        XDG_STATE_HOME: join(dir, "state"),
        XDG_CACHE_HOME: join(dir, "cache"),
        XDG_RUNTIME_DIR: runtime,
        TMPDIR: scratch,
        COTAL_HOME: cotalHome,
        COTAL_ALLOW_CHECKOUT_SEED: "1",
        COTAL_SKIP_CONNECTOR_SEED: "1",
        COTAL_NO_UPDATE_CHECK: "1",
        COTAL_TELEMETRY: "off",
        DO_NOT_TRACK: "1",
        NO_COLOR: "1",
      };

      const paths = daemonPaths(env, cotalHome);
      mkdirSync(paths.state, { recursive: true, mode: 0o700 });
      mkdirSync(paths.dir!, { recursive: true, mode: 0o700 });

      const unit = "cotal-daemon.service";
      const unitPath = join(config, "systemd", "user", unit);
      mkdirSync(dirname(unitPath), { recursive: true, mode: 0o700 });
      const initialUnit = [
        "[Unit]",
        "Description=Cotal machine daemon",
        "",
        "[Service]",
        "Type=notify",
        "NotifyAccess=all",
        "TimeoutStartSec=60",
        `Environment=PATH="${basePath}"`,
        "Environment=COTAL_DAEMON_NATIVE_SERVICE=1",
        `ExecStart="${process.execPath}" "${cli}" "daemon" "serve"`,
        "Restart=always",
        "RestartSec=2",
        "TimeoutStopSec=90",
        "KillMode=mixed",
        "",
        "[Install]",
        "WantedBy=default.target",
        "",
      ].join("\n");
      writeFileSync(unitPath, initialUnit, { mode: 0o600 });
      writeFileSync(
        join(paths.state, "service-unit.json"),
        `${JSON.stringify({
          v: 1,
          mechanism: "systemd-user",
          unit,
          unitPath,
          unitSha256: createHash("sha256").update(initialUnit).digest("hex"),
          installedAt: new Date().toISOString(),
        })}\n`,
        { mode: 0o600 },
      );

      // Write restorable interrupted-update record whose `previous` is "0.182.1" while CLI is `version`
      const snapshot = join(config, "cotal", `.update-snapshot-${opts.name}`);
      mkdirSync(snapshot, { recursive: true, mode: 0o700 });
      const savedCotalHome = process.env.COTAL_HOME;
      const savedXdgConfig = process.env.XDG_CONFIG_HOME;
      process.env.COTAL_HOME = cotalHome;
      process.env.XDG_CONFIG_HOME = config;
      try {
        writeUpdateRecovery({
          previous: "0.182.1",
          target: version,
          installed: version,
          phase: "verified-ready",
          reason: "global replacement in progress",
          owner: { pid: 2_147_483_644, start: "dead-setup-owner", nonce: `nonce-${opts.name}` },
          preparedRestart: false,
          snapshot,
        });
      } finally {
        if (savedCotalHome === undefined) delete process.env.COTAL_HOME;
        else process.env.COTAL_HOME = savedCotalHome;
        if (savedXdgConfig === undefined) delete process.env.XDG_CONFIG_HOME;
        else process.env.XDG_CONFIG_HOME = savedXdgConfig;
      }

      // Helper script that holds lifetime + serves fake daemon socket in a real child process so MainPID changes across restart!
      const fakeDaemonScript = join(dir, "fake-daemon.mjs");
      const lifetimeHref = new URL("../dist/daemon/lifetime.js", import.meta.url).href;
      writeFileSync(
        fakeDaemonScript,
        `import { chmodSync, rmSync } from "node:fs";
import { createServer } from "node:net";
const { generationOf, holdLifetime } = await import(${JSON.stringify(lifetimeHref)});
const [socketPath, lockPath, servedVersion, idpUrl, needsClaudeOnPath] = process.argv.slice(2);
rmSync(socketPath, { force: true });
const lifetime = holdLifetime(lockPath);
const server = createServer(peer => {
  peer.setEncoding("utf8");
  let buf = "";
  peer.on("data", chunk => {
    buf += chunk;
    for (let nl; (nl = buf.indexOf("\\n")) !== -1;) {
      const req = JSON.parse(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
      if (req.op === "spaces") {
        peer.write(JSON.stringify({ v: ${DAEMON_PROTOCOL_VERSION}, id: req.id, ok: true, result: { spaces: [], signedInProviders: [idpUrl], failedProviders: [], refresh: "ok" } }) + "\\n");
        continue;
      }
      const connectors = needsClaudeOnPath === "1"
        ? [{ agent: "claude", state: "unavailable", reason: "claude harness needs claude on PATH" }]
        : [{ agent: "claude", state: "available" }];
      const managers = [{ space: "alpha", state: "answering", instanceId: "mgr_1", connectors }];
      const account = {
        idpUrl,
        sub: "user_1",
        label: "smoke@example.test",
        computer: "smoke-host",
        machineId: "11111111-1111-4111-8111-111111111111",
        mode: "account",
        hostSupport: "supported",
        lastRegistration: new Date().toISOString(),
        spaces: [{ space: "alpha", desired: true, observed: "answering" }],
      };
      peer.write(JSON.stringify({
        v: ${DAEMON_PROTOCOL_VERSION},
        id: req.id,
        ok: true,
        result: {
          state: "ready",
          version: servedVersion,
          protocol: ${DAEMON_PROTOCOL_VERSION},
          pid: process.pid,
          managers,
          account: { ...account, accounts: [account] },
        },
      }) + "\\n");
    }
  });
});
await new Promise(resolve => server.listen(socketPath, resolve));
chmodSync(socketPath, 0o600);
lifetime.publishing(generationOf(socketPath));
console.log("READY");
const stop = () => { server.close(() => { lifetime.release(); rmSync(socketPath, { force: true }); process.exit(0); }); };
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
`,
        { mode: 0o600 },
      );

      async function spawnFakeDaemon(servedVer: string, needsClaude: boolean): Promise<ReturnType<typeof spawn>> {
        const child = spawn(
          process.execPath,
          [fakeDaemonScript, paths.socket, paths.lock, servedVer, idp, needsClaude ? "1" : "0"],
          { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"], timeout: 60_000, killSignal: "SIGKILL" },
        );
        await new Promise<void>((resolve, reject) => {
          let out = "";
          let err = "";
          child.stdout!.on("data", (c) => {
            out += String(c);
            if (out.includes("READY")) resolve();
          });
          child.stderr!.on("data", (c) => {
            err += String(c);
          });
          child.once("exit", (code) => reject(new Error(`fake daemon exited early (${code}): ${err}`)));
        });
        return child;
      }

      // For PATH-refresh and desktop-app-refresh: initial daemon runs `version` (so ensureInstalled does not restart it; refreshApplications restarts it!).
      // For version-mismatch modes: initial daemon runs `"0.181.0"` (so ensureInstalledUnderClosure restarts it!).
      const initialVer =
        opts.mode === "version-mismatch" || opts.mode === "version-mismatch-then-path-refresh" ? "0.181.0" : version;
      let activeDaemon: ReturnType<typeof spawn> | undefined = await spawnFakeDaemon(initialVer, opts.mode === "path-refresh-32s");
      let mainPid = activeDaemon.pid!;
      let closureFreeDuringStart = false;
      let serviceLockFreeDuringStart = false;
      let startCalls = 0;

      const control = createServer(async (req, res) => {
        if (req.url === "/stop") {
          if (activeDaemon) {
            await killAndAwaitExit(activeDaemon, "SIGTERM");
            activeDaemon = undefined;
            mainPid = 0;
          }
          res.end("ok");
          return;
        }
        if (req.url === "/start") {
          startCalls++;
          if (startCalls === 1) {
            closureFreeDuringStart = inspectLock(join(cotalHome, ".update-closure.lock")).state === "absent";
            serviceLockFreeDuringStart = inspectLock(join(paths.state, "service-repair.lock")).state === "absent";
            if (opts.mode === "path-refresh-32s") {
              // Exceeds main's old 30_000 ms nativeRun timeout, proving restartInstalled uses 65_000 ms!
              await delay(31_500);
            }
            writeFileSync(join(cotalHome, "update-recovery.json"), "null\n", { mode: 0o600 });
            const needsPathRefresh = opts.mode === "version-mismatch-then-path-refresh";
            setTimeout(() => {
              void spawnFakeDaemon("0.182.1", needsPathRefresh).then((d) => {
                activeDaemon = d;
                mainPid = d.pid!;
              });
            }, 80);
            res.writeHead(500).end("Job for cotal-daemon.service failed because the control process exited with error code.");
            return;
          }
          // Subsequent normal start after update-recovery.json is already cleared (e.g. follow-on PATH refresh in the same setup run)
          activeDaemon = await spawnFakeDaemon("0.182.1", false);
          mainPid = activeDaemon.pid!;
          res.end("ok");
          return;
        }
        if (req.url === "/show") {
          res.end(`ActiveState=${mainPid > 0 ? "active" : "activating"}\nMainPID=${mainPid}\n`);
          return;
        }
        res.end("ok");
      });
      await new Promise<void>((resolve) => control.listen(0, "127.0.0.1", resolve));
      const controlPort = (control.address() as AddressInfo).port;

      writeFileSync(
        join(native, "systemctl"),
        `#!${process.execPath}
const args = process.argv.slice(2);
if (args.join(" ") === "--user show-environment") {
  console.log(${JSON.stringify(`XDG_CONFIG_HOME=${config}`)});
  process.exit(0);
}
if (args.includes("show") && args.includes("cotal-daemon.service")) {
  fetch("http://127.0.0.1:${controlPort}/show").then(r => r.text()).then(t => { process.stdout.write(t); process.exit(0); }).catch(() => process.exit(99));
} else {
  const op = args.includes("daemon-reload") ? "daemon-reload" : args.at(-2);
  fetch("http://127.0.0.1:${controlPort}/" + op).then(async r => {
    const t = await r.text();
    if (!r.ok) { process.stderr.write(t + "\\n"); process.exit(1); }
    process.exit(0);
  }).catch(() => process.exit(99));
}
`,
        { mode: 0o700 },
      );

      try {
        if (opts.mode === "desktop-app-refresh") {
          const setupDistHref = new URL("../dist/daemon/setup.js", import.meta.url).href;
          const desktopPathHref = new URL("../dist/daemon/desktop-path.js", import.meta.url).href;
          const driver = join(dir, "run-app-refresh.mjs");
          writeFileSync(
            driver,
            `process.argv[1] = ${JSON.stringify(cli)};
process.execArgv = [];
const { refreshServiceForApplication } = await import(${JSON.stringify(setupDistHref)});
const { serviceApplicationPath } = await import(${JSON.stringify(desktopPathHref)});
const lines = [];
const result = await refreshServiceForApplication(
  {
    paths: ${JSON.stringify(paths)},
    daemonHome: undefined,
    version: ${JSON.stringify(version)},
    report: line => lines.push(line),
  },
  [${JSON.stringify(extraBin)}],
  {
    path: serviceApplicationPath(${JSON.stringify(`${extraBin}:${basePath}`)}, "linux", ${JSON.stringify(env.HOME!)}),
    assertOwner() {},
  },
);
console.log(JSON.stringify({ result, lines }));
`,
            { mode: 0o600 },
          );
          const appChild = spawn(process.execPath, [driver], {
            cwd: dir,
            env,
            stdio: ["ignore", "pipe", "pipe"],
            timeout: 30_000,
            killSignal: "SIGKILL",
          });
          let appOut = "";
          let appErr = "";
          appChild.stdout.on("data", (c) => {
            appOut += String(c);
          });
          appChild.stderr.on("data", (c) => {
            appErr += String(c);
          });
          const appCode = await new Promise<number | null>((resolve) => appChild.once("close", resolve));
          const parsed = appCode === 0 ? (JSON.parse(appOut) as { result: boolean; lines: string[] }) : undefined;
          check(
            "refreshServiceForApplication pins waitForDaemon to recoveredVersion ('0.182.1') and returns true",
            appCode === 0 &&
              parsed?.result === true &&
              closureFreeDuringStart &&
              serviceLockFreeDuringStart &&
              readFileSync(unitPath, "utf8").includes(`Environment=PATH="${extraBin}:${basePath}:`),
            { appCode, appOut, appErr, parsed, closureFreeDuringStart, serviceLockFreeDuringStart },
          );
          return;
        }

        const child = spawn(process.execPath, [cli, "daemon", "setup", "--json"], {
          cwd: dir,
          env,
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 75_000,
          killSignal: "SIGKILL",
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (c) => {
          stdout += String(c);
        });
        child.stderr.on("data", (c) => {
          stderr += String(c);
        });
        const code = await new Promise<number | null>((resolve) => child.once("close", resolve));

        if (opts.mode === "path-refresh-32s") {
          check(
            "PATH-refresh restart taking >30s + startup recovery to 0.182.1 exits 0 and rewrites unit PATH",
            code === 0 &&
              closureFreeDuringStart &&
              serviceLockFreeDuringStart &&
              stderr.includes(`service: updating ${unit} pinned PATH`) &&
              stderr.includes(`service: restarted ${unit} with the updated PATH`) &&
              readFileSync(unitPath, "utf8").includes(`Environment=PATH="${extraBin}:${basePath}:`),
            { code, stdout, stderr, closureFreeDuringStart, serviceLockFreeStart: serviceLockFreeDuringStart },
          );
        } else if (opts.mode === "version-mismatch-then-path-refresh") {
          check(
            "version-mismatch recovery followed by PATH-refresh restart in the same setup run waits for restored 0.182.1 and exits 0",
            code === 0 &&
              startCalls === 2 &&
              stderr.includes(`service: ${unit} restarted through its recorded service to load Cotal 0.182.1`) &&
              stderr.includes(`service: updating ${unit} pinned PATH`) &&
              stderr.includes(`service: restarted ${unit} with the updated PATH`) &&
              readFileSync(unitPath, "utf8").includes(`Environment=PATH="${extraBin}:${basePath}:`),
            { code, startCalls, stderr },
          );
        } else {
          const doc = JSON.parse(stdout) as { result: { steps: Array<{ step: string; outcome: string; detail: string }> } };
          check(
            "version-mismatch restart with startup recovery reports the restored previous version (0.182.1), never the unloaded CLI version",
            code === 0 &&
              stderr.includes(`service: ${unit} restarted through its recorded service to load Cotal 0.182.1`) &&
              !stderr.includes(`load Cotal ${version}`) &&
              doc.result.steps.some(
                (s) =>
                  s.step === "install" &&
                  s.detail === `${unit} restarted through its recorded service to load Cotal 0.182.1`,
              ),
            { code, stderr, steps: doc.result.steps },
          );
        }
      } finally {
        if (activeDaemon) {
          await killAndAwaitExit(activeDaemon, "SIGTERM");
        }
        await new Promise<void>((resolve) => control.close(() => resolve()));
        if (existsSync(paths.socket)) rmSync(paths.socket, { force: true });
      }
    }

    try {
      await runSetupRecoveryScenario({ name: "cell10a-path-refresh-32s", mode: "path-refresh-32s" });
      await runSetupRecoveryScenario({ name: "cell10b-version-mismatch", mode: "version-mismatch" });
      await runSetupRecoveryScenario({
        name: "c10d-vm-path",
        mode: "version-mismatch-then-path-refresh",
      });
      await runSetupRecoveryScenario({ name: "cell10c-desktop-app-refresh", mode: "desktop-app-refresh" });
    } finally {
      await new Promise<void>((resolve) => idpServer.close(() => resolve()));
    }
  }

  // ---- Cell 11: Interrupted upgrade to a new generation, with and without a killed recovery ----
  {
    const fixtureRoot = join(root, "cell11-shared-fixture");
    const built = spawnSync(
      process.execPath,
      [join(repo, "bin/smoke/build-daemon-upgrade-fixture.mjs"), fixtureRoot, "--workspace-source"],
      { cwd: repo, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 300_000, killSignal: "SIGKILL" },
    );
    check(
      "upgrade fixture built offline",
      built.status === 0,
      { status: built.status, signal: built.signal, error: built.error?.message, stderr: built.stderr },
    );

    const reversionTree = (treeDir: string, ver: string): void => {
      const rootPkg = JSON.parse(readFileSync(join(treeDir, "package.json"), "utf8")) as {
        version: string;
        dependencies?: Record<string, string>;
      };
      rootPkg.version = ver;
      for (const k of Object.keys(rootPkg.dependencies ?? {})) {
        if (k.startsWith("@cotal-ai/")) rootPkg.dependencies![k] = ver;
      }
      writeFileSync(join(treeDir, "package.json"), `${JSON.stringify(rootPkg, null, 2)}\n`);
      for (const entry of readdirSync(join(treeDir, "seeded-connectors"), { withFileTypes: true })) {
        const p = join(treeDir, "seeded-connectors", entry.name, "package.json");
        if (entry.isDirectory() && existsSync(p)) {
          const c = JSON.parse(readFileSync(p, "utf8")) as { version: string };
          c.version = ver;
          writeFileSync(p, `${JSON.stringify(c, null, 2)}\n`);
        }
      }
      const walkFirstParty = (nm: string): void => {
        const scopeDir = join(nm, "@cotal-ai");
        if (!existsSync(scopeDir)) return;
        for (const entry of readdirSync(scopeDir, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const pkgRoot = join(scopeDir, entry.name);
          const mf = join(pkgRoot, "package.json");
          if (existsSync(mf)) {
            const m = JSON.parse(readFileSync(mf, "utf8")) as Record<string, unknown>;
            m.version = ver;
            for (const field of ["dependencies", "optionalDependencies", "peerDependencies"]) {
              const deps = m[field] as Record<string, string> | undefined;
              for (const k of Object.keys(deps ?? {})) {
                if (k.startsWith("@cotal-ai/")) deps![k] = ver;
              }
            }
            writeFileSync(mf, `${JSON.stringify(m, null, 2)}\n`);
            // The retained workflow worker names its package version in a checked header.
            const worker = join(pkgRoot, "dist/engine/worker-entry.retained.js");
            if (existsSync(worker)) {
              const bytes = readFileSync(worker);
              const code = bytes.subarray(bytes.indexOf(0x0a) + 1);
              writeFileSync(worker, Buffer.concat([Buffer.from(`// retained worker ${JSON.stringify(ver)} ${createHash("sha256").update(code).digest("hex")}\n`), code]));
            }
          }
          if (existsSync(join(pkgRoot, "node_modules"))) walkFirstParty(join(pkgRoot, "node_modules"));
        }
      };
      walkFirstParty(join(treeDir, "node_modules"));
    };

    const baselineVersion = "0.185.3";
    const headVersion = "0.999.0";
    const baseTree = join(fixtureRoot, "hoisted-fix2-0.151.2");
    reversionTree(baseTree, baselineVersion);
    const headTree = join(fixtureRoot, "hoisted-fix2-0.151.3");
    reversionTree(headTree, headVersion);

    async function runInterruptedUpgradeCell(preparedRestart: boolean, resume?: "startup" | "update" | "stock" | "live-owner"): Promise<void> {
      const label = resume ? `c11-killed-${resume}` : preparedRestart ? "c11a-prepared" : "c11b-deferred";
      const previousVersion = resume === "stock" ? "0.185.4" : baselineVersion;
      const previousTree = resume === "stock" ? process.env.DAEMON_RECOVERY_STOCK_FIXTURE! : baseTree;
      const dir = join(root, label);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const env = cleanBaseEnv(dir);
      const prefix = join(dir, "prefix");
      const cache = join(dir, "npm-cache");
      const native = join(dir, "native");
      for (const d of [prefix, cache, native]) mkdirSync(d, { recursive: true, mode: 0o700 });

      Object.assign(env, {
        PATH: `${native}:${join(prefix, "bin")}:${process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin"}`,
        npm_config_prefix: prefix,
        npm_config_cache: cache,
        npm_config_update_notifier: "false",
        npm_config_audit: "false",
        npm_config_fund: "false",
        COTAL_SKIP_CONNECTOR_SEED: "1",
      });
      writeSeedState(env.XDG_CONFIG_HOME!, previousVersion);

      mkdirSync(join(prefix, "lib/node_modules"), { recursive: true, mode: 0o755 });
      mkdirSync(join(prefix, "bin"), { recursive: true, mode: 0o755 });
      const cpBase = spawnSync("cp", ["-a", previousTree, join(prefix, "lib/node_modules/cotal-ai")], {
        cwd: dir,
        encoding: "utf8",
        timeout: 60_000,
        killSignal: "SIGKILL",
      });
      check(`${label}: initial global placement of ${previousVersion} succeeded`, cpBase.status === 0, cpBase.stderr || cpBase.stdout);
      symlinkSync("../lib/node_modules/cotal-ai/dist/cotal.js", join(prefix, "bin/cotal"));
      chmodSync(join(prefix, "lib/node_modules/cotal-ai/dist/cotal.js"), 0o755);

      const installedRoot = realpathSync(join(prefix, "lib/node_modules/cotal-ai"));
      const installedEntry = join(installedRoot, "dist/cotal.js");
      const paths = daemonPaths(env, env.COTAL_HOME!);
      mkdirSync(paths.state, { recursive: true, mode: 0o700 });
      const unitDir = join(env.XDG_CONFIG_HOME!, "systemd", "user");
      mkdirSync(unitDir, { recursive: true, mode: 0o700 });
      const unitPath = join(unitDir, "cotal-daemon.service");
      const unitBytes = [
        "[Unit]",
        "Description=Cotal machine daemon",
        "",
        "[Service]",
        "Type=notify",
        "NotifyAccess=all",
        "TimeoutStartSec=60",
        `Environment=PATH="${env.PATH}"`,
        "Environment=COTAL_DAEMON_NATIVE_SERVICE=1",
        `ExecStart="${process.execPath}" "${installedEntry}" "daemon" "serve"`,
        "Restart=always",
        "OOMPolicy=continue",
        "",
      ].join("\n");
      writeFileSync(unitPath, unitBytes, { mode: 0o600 });
      const receiptPath = join(paths.state, "service-unit.json");
      const receiptText = `${JSON.stringify({
        v: 1,
        mechanism: "systemd-user",
        unit: "cotal-daemon.service",
        unitPath,
        unitSha256: createHash("sha256").update(unitBytes).digest("hex"),
        installedAt: new Date().toISOString(),
      })}\n`;
      writeFileSync(receiptPath, receiptText, { mode: 0o600 });

      const childStartCallsFile = join(dir, "child-systemctl-starts.log");
      writeFileSync(
        join(native, "systemctl"),
        `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args.join(" ") === "--user show-environment") {
  console.log(${JSON.stringify(`XDG_CONFIG_HOME=${env.XDG_CONFIG_HOME}`)});
  process.exit(0);
}
if (args.some(a => a.includes("UnitFileState"))) {
  console.log("enabled");
  process.exit(0);
}
if (args.includes("start")) {
  fs.appendFileSync(${JSON.stringify(childStartCallsFile)}, args.join(" ") + "\\n");
  process.exit(0);
}
process.exit(0);
`,
        { mode: 0o700 },
      );

      const interruptStageScript = join(dir, "stage-interrupt.mjs");
      const execTxHref = new URL("../dist/execution-transaction.js", import.meta.url).href;
      const snapshotHref = new URL("../../implementations/cli/dist/lib/update-snapshot.js", import.meta.url).href;
      const workspaceHref = new URL("../../packages/workspace/dist/index.js", import.meta.url).href;
      writeFileSync(
        interruptStageScript,
        `const { journalExecutionTransaction, publishExecutionTransaction, retainExecutionGeneration } = await import(${JSON.stringify(execTxHref)});
const { snapshotUpdateClosure } = await import(${JSON.stringify(snapshotHref)});
const { claimUpdateClosureAccess, updateClosureOwner, writeUpdateRecovery } = await import(${JSON.stringify(workspaceHref)});
const release = claimUpdateClosureAccess();
const snapshot = snapshotUpdateClosure();
const generation = retainExecutionGeneration(${JSON.stringify(installedRoot)}, ${JSON.stringify(headTree)});
const journal = journalExecutionTransaction(${JSON.stringify(installedRoot)}, generation, ${JSON.stringify(installedEntry)});
writeUpdateRecovery({
  previous: ${JSON.stringify(previousVersion)},
  target: ${JSON.stringify(headVersion)},
  installed: ${JSON.stringify(previousVersion)},
  phase: "replacing",
  reason: "staged execution replacement in progress",
  owner: updateClosureOwner(),
  preparedRestart: ${JSON.stringify(preparedRestart)},
  execution: journal,
  snapshot: snapshot.path,
});
${resume === "live-owner" ? `const { existsSync, writeFileSync } = await import("node:fs");
writeFileSync(${JSON.stringify(join(dir, "owner-ready"))}, "1");
while (!existsSync(${JSON.stringify(join(dir, "owner-publish"))})) await new Promise(resolve => setTimeout(resolve, 20));
` : ""}publishExecutionTransaction(${JSON.stringify(installedRoot)}, journal);
${resume === "live-owner" ? `writeFileSync(${JSON.stringify(join(dir, "owner-published"))}, "1");
setInterval(() => {}, 1000);
` : `release();
process.exit(0);
`}`,
        { mode: 0o600 },
      );
      if (resume === "live-owner") return liveOwnerRestore(label, dir, env, installedEntry, interruptStageScript, paths);
      const stageRun = spawnSync(process.execPath, [interruptStageScript], {
        cwd: dir,
        env,
        encoding: "utf8",
        timeout: 240_000,
        killSignal: "SIGKILL",
      });
      check(`${label}: staged ${previousVersion} -> head interruption prepared cleanly`, stageRun.status === 0, { signal: stageRun.signal, error: stageRun.error?.message, output: stageRun.stderr || stageRun.stdout });
      if (stageRun.status !== 0) return;

      const verBefore = spawnSync(process.execPath, [installedEntry, "--version"], {
        cwd: dir,
        env,
        encoding: "utf8",
        timeout: 15_000,
        killSignal: "SIGKILL",
      });
      check(
        `${label}: installed entry reports headVersion before native daemon serve startup recovery`,
        verBefore.status === 0 && verBefore.stdout.split(/\r?\n/, 1)[0] === `cotal-ai ${headVersion}`,
        verBefore.stdout + verBefore.stderr,
      );

      if (resume) {
        const nativeEnv = { ...env, COTAL_DAEMON_NATIVE_SERVICE: "1" };
        const auto = resume !== "update";
        const preference = join(env.COTAL_HOME!, "update-settings.json");
        const prefs = JSON.stringify({ v: 1, auto, notify: false });
        writeFileSync(preference, prefs, { mode: 0o600 });
        const crash = await killWhileReconciling(installedEntry, dir, nativeEnv, paths);
        check(`${label}: durable rollback record and parked receipt survive SIGKILL`, crash.clean &&
          crash.intent.previous === previousVersion && crash.intent.target === headVersion && crash.intent.reason === "staged execution replacement in progress", crash);
        if (resume === "stock") {
          check(`${label}: stock 0.185.4 answers but automatic updates remain unavailable`, await verifyRestoredStartup(installedEntry, dir, nativeEnv, paths, previousVersion, false));
          check(`${label}: stock leaves the parked receipt and durable intent alone`, readFileSync(preference, "utf8") === prefs &&
            !existsSync(receiptPath) && existsSync(startupRecoveryParkedReceiptFile(paths)) && existsSync(join(paths.state, "service-startup-rollback.json")));
          return;
        }
        if (resume === "update") {
          const result = spawnSync(process.execPath, [installedEntry, "update"], { cwd: dir, env, encoding: "utf8", timeout: 45_000, killSignal: "SIGKILL" });
          check(`${label}: first operator update reconciles the rollback`, result.status === 0, result.stderr || result.stdout);
          check(`${label}: update alone restores the receipt without starting the service`, existsSync(receiptPath) &&
            !existsSync(startupRecoveryParkedReceiptFile(paths)) && !existsSync(childStartCallsFile));
        }
        check(`${label}: restored daemon answers with original automatic-update eligibility`, await verifyRestoredStartup(installedEntry, dir, nativeEnv, paths, baselineVersion, auto));
        check(`${label}: recovery finishes once and preserves the saved preference`, readFileSync(preference, "utf8") === prefs &&
          existsSync(receiptPath) && readFileSync(receiptPath, "utf8") === receiptText && !existsSync(startupRecoveryParkedReceiptFile(paths)) &&
          !existsSync(join(paths.state, "service-startup-rollback.json")));
        return;
      }

      const recoveryStarted = Date.now();
      const serveChild = spawn(process.execPath, [installedEntry, "daemon", "serve"], {
        cwd: dir,
        env: { ...env, COTAL_DAEMON_NATIVE_SERVICE: "1" },
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
        timeout: 50_000,
        killSignal: "SIGKILL",
      });
      const groupTimeout = setTimeout(() => killRecoveryGroups(serveChild.pid, env.TMPDIR!), 45_000);
      let serveOut = "";
      serveChild.stdout.on("data", (chunk) => {
        serveOut += String(chunk);
      });
      serveChild.stderr.on("data", (chunk) => {
        serveOut += String(chunk);
      });
      const serveClosed = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
        serveChild.once("error", reject);
        serveChild.once("close", (code, signal) => resolve({ code, signal }));
      }).finally(() => clearTimeout(groupTimeout));
      const recoveryElapsed = Date.now() - recoveryStarted;

      check(
        `${label}: native daemon serve restores ${baselineVersion} cleanly without child self-wait or /dev/null error`,
        serveClosed.signal === null &&
          serveClosed.code !== 0 &&
          recoveryElapsed < 35_000 &&
          serveOut.includes(`Restored cotal-ai@${baselineVersion} after an interrupted update.`) &&
          serveOut.includes("interrupted update restored the previous installation; restart the daemon with the restored CLI") &&
          (!preparedRestart || serveOut.includes("hosted Manager continuity: daemon lifetime proves no live host")) &&
          !serveOut.includes("waiting up to 120s for Cotal") &&
          !serveOut.includes("/dev/null"),
        { serveClosed, recoveryElapsed, serveOut },
      );
      check(
        `${label}: restored ${baselineVersion} reconcile child did not invoke systemctl start during startup recovery`,
        !existsSync(childStartCallsFile),
        existsSync(childStartCallsFile) ? readFileSync(childStartCallsFile, "utf8") : "",
      );
      check(
        `${label}: service-unit.json is restored intact and service-startup-recovery.json is removed`,
        existsSync(receiptPath) &&
          !existsSync(startupRecoveryParkedReceiptFile(paths)) &&
          readFileSync(receiptPath, "utf8") === receiptText,
      );
      check(
        `${label}: update-recovery.json holds exact null tombstone after startup recovery`,
        readFileSync(join(env.COTAL_HOME!, "update-recovery.json"), "utf8").trim() === "null",
      );
      const verAfter = spawnSync(process.execPath, [installedEntry, "--version"], {
        cwd: dir,
        env,
        encoding: "utf8",
        timeout: 15_000,
        killSignal: "SIGKILL",
      });
      check(
        `${label}: installed entry reports restored ${baselineVersion} after startup recovery`,
        verAfter.status === 0 && verAfter.stdout.split(/\r?\n/, 1)[0] === `cotal-ai ${baselineVersion}`,
        verAfter.stdout + verAfter.stderr,
      );
    }

    await runInterruptedUpgradeCell(true, "live-owner");
    if (!liveOwnerOnly) {
    await runInterruptedUpgradeCell(true);
    await runInterruptedUpgradeCell(false);
    await runInterruptedUpgradeCell(true, "startup");
    await runInterruptedUpgradeCell(true, "update");
    if (process.env.DAEMON_RECOVERY_STOCK_FIXTURE) await runInterruptedUpgradeCell(true, "stock");
    await proveNonStagedPreflightWait(join(root, "non-staged-preflight"));
    }
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}

finish();
