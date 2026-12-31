/**
 * Automatic update hand-off timeout and custody controls across POSIX child execution, macOS
 * launchd runner/cleanup, and Windows receipt validation/cleanup. Native launchd custody
 * (bootstrap/bootout of real LaunchAgents) and Windows Task Scheduler registration are not
 * graded here; the macOS runner and cleanup cells drive update-launchd-runner and
 * cleanLaunchUpdate with synthetic receipts under a private temp root (and a reparented runner
 * process) to grade the runner's result file and cleanup custody under injected faults.
 *
 * Every child is ended only through owned ChildProcess handles; descendants self-exit on a
 * bounded timer, a stop file, and a parent-gone check. No numeric PID is ever signalled from
 * outside. Output is labels only. Off-OS cells print NOT REACHED and are not counted.
 *
 * Run: pnpm smoke:auto-update-handoff-timeout
 */
import "../../implementations/cli/smoke/update-isolation.js";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { emitSentinel, smokeTelemetryOff } from "@cotal-ai/smoke-kit";
import { readWindowsUpdatePause, UPDATE_HOUR_MS, win32ProcessBinding } from "@cotal-ai/workspace";
import { processBirth } from "../daemon/lifetime.js";
import * as handoffLimit from "../daemon/update-handoff-limit.js";
import { handoffDeadline, UPDATE_HANDOFF_LIMIT_MS } from "../daemon/update-handoff-limit.js";
import { runUpdaterWithLimit } from "../daemon/update-launchd-child.js";
import { launchUpdateDisposition, readLaunchUpdateResult, renderUpdateLaunchAgent } from "../daemon/update-launchd.js";
import { cleanWindowsUpdate, readWindowsUpdate, renderAutomaticUpdateTask, renderWindowsUpdateTask } from "../daemon/update-windows.js";

const savedCotalHome = process.env.COTAL_HOME;
const savedHome = process.env.HOME;
const savedXdg = process.env.XDG_CONFIG_HOME;

for (const key of Object.keys(process.env)) {
  if (key.startsWith("COTAL_")) delete process.env[key];
}
Object.assign(process.env, smokeTelemetryOff);
process.env.NO_COLOR = "1";
process.env.COTAL_SKIP_CONNECTOR_SEED = "1";

const baseChildEnv = (): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith("COTAL_") && k !== "NODE_OPTIONS" && k !== "NODE_PATH"),
  ),
  ...smokeTelemetryOff,
  NO_COLOR: "1",
  COTAL_SKIP_CONNECTOR_SEED: "1",
});

const isPosix = process.platform === "linux" || process.platform === "darwin";
const isMac = process.platform === "darwin";
const isWin = process.platform === "win32";

const DIST_DAEMON = join(import.meta.dirname, "..", "dist", "daemon");
const CHILD_DIST_JS = join(DIST_DAEMON, "update-launchd-child.js");
const LIFETIME_DIST_JS = join(DIST_DAEMON, "lifetime.js");
const RUNNER_DIST_JS = join(DIST_DAEMON, "update-launchd-runner.js");
const LAUNCHD_DIST_JS = join(DIST_DAEMON, "update-launchd.js");

let scratch = "";
try {
  scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "autoupd-handoff-")));
  if (!isWin) chmodSync(scratch, 0o700);
} catch {
  console.error("  ✗ suite setup failed before grading all cells");
  emitSentinel({ passed: 0, failed: 1 });
  process.exit(1);
}

const mkPrivate = (...dirs: string[]): void => {
  for (const dir of dirs) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!isWin) chmodSync(dir, 0o700);
  }
};

const ownedHandles = new Set<ChildProcess>();
const stopFiles = new Set<string>();

const trackOwned = (child: ChildProcess): ChildProcess => {
  ownedHandles.add(child);
  child.once("close", () => { ownedHandles.delete(child); });
  return child;
};

const registerStopFile = (file: string): string => {
  stopFiles.add(file);
  return file;
};

const triggerStopFile = (file: string): void => {
  try { writeFileSync(file, "stop\n", { mode: 0o600 }); } catch { /* Scratch already removed. */ }
};

const safeBirth = (pid: number): string | undefined => {
  if (!Number.isSafeInteger(pid) || pid <= 1) return undefined;
  try { return processBirth(pid); } catch { return undefined; }
};

const readFaultCount = (file: string): number => {
  if (!existsSync(file)) return -1;
  const n = Number(readFileSync(file, "utf8").trim());
  return Number.isInteger(n) && n >= 0 ? n : -1;
};

const endOwnedHandles = (): void => {
  for (const file of stopFiles) triggerStopFile(file);
  for (const child of ownedHandles) {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill("SIGKILL"); } catch { /* Already exited. */ }
    }
  }
};

const onSignal = (sig: NodeJS.Signals): void => {
  try { endOwnedHandles(); } catch { /* Best-effort teardown on signal. */ }
  try { rmSync(scratch, { recursive: true, force: true }); } catch { /* Best-effort teardown on signal. */ }
  process.exit(sig === "SIGINT" ? 130 : 143);
};
process.once("SIGINT", () => onSignal("SIGINT"));
process.once("SIGTERM", () => onSignal("SIGTERM"));

let passed = 0;
let failed = 0;
const recordedLabels = new Set<string>();
const pass = (label: string): void => { recordedLabels.add(label); passed++; console.log(`  ✓ ${label}`); };
const fail = (label: string): void => { recordedLabels.add(label); failed++; console.error(`  ✗ ${label}`); };
const grade = (label: string, ok: boolean): void => { if (ok) pass(label); else fail(label); };
const notReachedOffOs = (label: string): void => { recordedLabels.add(label); console.log(`  NOT REACHED: ${label}`); };
// A cell whose setup was not reached on its own platform is neither a pass nor a failure: it is
// counted apart, printed without a cross, and still fails the run with one fixed line at the end.
let unreached = 0;
const notReachedOnOs = (label: string): void => { recordedLabels.add(label); unreached++; console.error(`  NOT REACHED: ${label}`); };

/** What stage A records for a counted interruption: the approved sentence, with no instruction. The
 *  status line while paused stays main's interrupted sentence. */
const HANDOFF_INTERRUPTED = "The last automatic update was interrupted.";

const LABELS = {
  c1Clean: "control: disposable child exiting before the limit resolves cleanly with no timeout",
  c2Timeout: "disposable child outliving the limit and grace period is ended with a bounded timeout",
  c3aLateCloseExit: "disposable child exiting before limit with late close keeps its clean exit verdict",
  c3bLateCloseTimers: "disposable child exiting on SIGTERM with late close leaves zero runner timers active",
  c4aBirthControl: "control (injected birth hook inactive): child runner resolves clean exit and bounded timeout",
  c4bBirthTimeout: "injected unreadable start token at timeout: child runner rejects cleanly instead of hanging",
  c4cRunnerControl: "control (synthetic receipt, reparented runner, birth hook inactive): runner result file records done:true on clean exit",
  c4dRunnerCustody: "synthetic receipt, reparented runner, injected unreadable start token: runner result file keeps done:false and does not stall",
  c5aKillControl: "control (injected kill hook inactive): child runner settles timeout with zero uncaughtException",
  c5bKillThrow: "injected throwing timer signal (EPERM): error rejects cleanly with zero uncaughtException",
  c6aMacPure: "control: macOS LaunchAgent renders as one-shot and launchUpdateDisposition handles in-time states",
  c6bMacCleanControl: "control (synthetic receipt, birth hook inactive): macOS cleanLaunchUpdate keeps held receipt and result on live runner",
  c6cMacCleanUnknown: "synthetic receipt, injected unreadable runner birth: macOS cleanLaunchUpdate keeps held receipt and result without gone proof",
  c7WinPure: "control: Windows task renders finite limit, Manager task stays PT0S, and readWindowsUpdate validates receipts",
  c8aWinCleanControl: "control: Windows cleanWindowsUpdate pauses undrained same-boot receipt before deadline",
  c8bWinCleanExpired: "Windows cleanWindowsUpdate keeps an already-paused undrained same-boot receipt paused on its nonce after the outer deadline, and its recheck counts the timeout once with a bounded next",
  c8cWinExpiredRetries: "Windows cleanWindowsUpdate counts an expired same-boot receipt whose helper is gone undrained once under the interrupted sentence, keeps it paused on its receipt, and schedules its recheck at most an hour out, not never",
  c8gWinDrainedTimeoutText: "Windows cleanWindowsUpdate keeps the helper's own recorded timeout when a drained helper that timed out is cleaned up before the outer deadline",
  c8hWinRestartKeepsCount: "Windows daemon: after a restart, a transient cleanup failure on a counted, paused receipt does not overwrite the counted failure, and recovery keeps it",
  c8fWinClearedInterruption: "Windows daemon: a person's clearance of a counted, bounded interruption is recognised by its result alone and leaves the attempt due with the cleared sentence, before any normal update check",
  c17CappedTimeoutNoRetryClaim: "every system: an attempt capped after two failures whose last result is the hand-off timeout shows the existing failure-limit sentence, not a retry",
  c8iWinPausedNoNextAttempt: "Windows daemon: while a counted interruption keeps automatic updates paused, the status shows no next attempt",
  c8eWinDaemonKeepsCount: "Windows daemon: the counted timeout of an expired undrained hand-off survives the daemon's own persist, and a second tick moves neither the count nor its recheck",
  c9cNoTaskWideStop: "source only: Windows cleanup never stops the registered update task as a whole; a live owner is left to the task's own execution limit and observed",
  c9bHelperTimeoutText: "source only, no native cell: the Windows helper's own timeout records the shared timeout text, not a refusal",
  c9InnerBudget: "Windows helper's own update limit, drain and startup allowance end before its task limit and the receipt deadline",
  c10LateAdmission: "Windows helper admitted late waits only for the time its receipt deadline leaves and does not launch when that cannot cover the drain",
  c10bNextAttempt: "after a too-late Windows admission records the timed-out reason, the next attempt's receipt gives its helper a full budget",
  c10cCaptureConsumes: "Windows helper anchors one monotonic end at its budget and launches no updater when the steps before launch used the time",
  c11MacGroupControl: "control: macOS cleanLaunchUpdate retires a failed receipt when the runner's process group is empty",
  c11MacGroupLive: "macOS cleanLaunchUpdate keeps a failed receipt while a process remains in the runner's recorded process group",
  c12MacGroupReused: "synthetic: macOS cleanLaunchUpdate retires a failed receipt whose recorded runner start token does not match the live leader of its recorded group, instead of holding it for good",
  c13MacLateResult: "macOS cleanLaunchUpdate keeps the receipt when a runner's result appears after cleanup first read it, instead of retiring a live runner",
  c14aSpawnCounterControl: "control: the runner's spawn counter reads at least one when an on-time macOS runner does launch its updater",
  c14MacLateRunner: "macOS runner admitted after its receipt's deadline spawns no updater, exits failed, records its result, and records the timeout once",
  c15MacSameRunnerChanged: "macOS cleanLaunchUpdate judges a runner by the result it reads after launchd: a same-runner result that turned done is settled completed or held, and one that lost its recorded (synthetic) group between the reads is held",
  c16MacLimitAtSpawn: "macOS runner measures the time its receipt's deadline leaves when it spawns the updater, not before its settings and log work",
  c18MacRestartKeepsCount: "macOS daemon: after a restart, a transient cleanup failure on a runner that counted its own timeout does not overwrite that count, and the settled attempt keeps it",
  suiteSetup: "suite setup failed before grading all cells",
  suiteTeardown: "suite teardown failed while cleaning temp root",
} as const;

const writeBirthHook = (): string => {
  const hookPath = join(scratch, "birth-fault-hook.mjs");
  writeFileSync(hookPath, [
    'import fs from "node:fs";',
    'import Module, { syncBuiltinESMExports } from "node:module";',
    'const target = process.env.COTAL_TEST_HOOK_TARGET;',
    'const activeTarget = !target || process.argv[1] === target;',
    'const countFile = activeTarget ? process.env.COTAL_TEST_FAULT_COUNT_FILE : undefined;',
    'const exitFile = activeTarget ? process.env.COTAL_TEST_RUNNER_EXIT_FILE : undefined;',
    'const spawnFile = activeTarget ? process.env.COTAL_TEST_SPAWN_COUNT_FILE : undefined;',
    'const origWrite = fs.writeFileSync.bind(fs);',
    'let faultHits = 0;',
    'const recordCount = () => { if (countFile) { try { origWrite(countFile, String(faultHits)); } catch {} } };',
    'if (activeTarget) recordCount();',
    'if (exitFile) { process.on("exit", (code) => { recordCount(); try { origWrite(exitFile, JSON.stringify({ code })); } catch {} }); }',
    'const settingsDelay = activeTarget ? Number(process.env.COTAL_TEST_SETTINGS_DELAY_MS ?? 0) : 0;',
    'const settingsAt = activeTarget ? process.env.COTAL_TEST_SETTINGS_AT_FILE : undefined;',
    'if (settingsDelay > 0) {',
    '  const origReadSync = fs.readFileSync;',
    '  let delayed = false;',
    '  fs.readFileSync = function delayedSettings(path, ...rest) {',
    '    if (!delayed && typeof path === "string" && path.endsWith("update-settings.json")) {',
    '      delayed = true;',
    // Records when the held read began and whether the runner had already been admitted (its result
    // file exists), so the hold is known to fall after admission and the runner's own time arithmetic.
    '      if (settingsAt) origWrite(settingsAt, `${Date.now()} ${fs.existsSync(String(process.env.COTAL_HOME) + "/update-launchd-result.json") ? "admitted" : "unadmitted"}`);',
    '      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, settingsDelay);',
    '    }',
    '    return origReadSync.call(this, path, ...rest);',
    '  };',
    '  syncBuiltinESMExports();',
    '}',
    'if (spawnFile) {',
    '  const cp = Module.createRequire(import.meta.url)("node:child_process");',
    '  let spawns = 0; fs.writeFileSync(spawnFile, "0");',
    '  const origSpawn = cp.spawn;',
    '  cp.spawn = function countedSpawn(...args) { spawns++; fs.writeFileSync(spawnFile, String(spawns)); return origSpawn.apply(this, args); };',
    '  syncBuiltinESMExports();',
    '}',
    'if (activeTarget && process.env.COTAL_TEST_WAIT_PPID1 === "1") {',
    '  delete process.env.COTAL_TEST_WAIT_PPID1;',
    '  const end = Date.now() + 2000;',
    '  const buf = new Int32Array(new SharedArrayBuffer(4));',
    '  while (process.ppid !== 1 && Date.now() < end) Atomics.wait(buf, 0, 0, 15);',
    '}',
    'const mode = activeTarget ? (process.env.COTAL_TEST_BIRTH_FAULT ?? "inactive") : "inactive";',
    'const seen = new Set();',
    'if (activeTarget && process.platform === "linux") {',
    '  const origRead = fs.readFileSync;',
    '  fs.readFileSync = function patchedReadFileSync(path, ...rest) {',
    '    if (mode !== "inactive" && typeof path === "string") {',
    '      const m = /^\\/proc\\/(\\d+)\\/stat$/.exec(path);',
    '      if (m && Number(m[1]) !== process.pid) {',
    '        const pid = Number(m[1]);',
    '        if (mode === "at_spawn" || (mode === "after_first" && seen.has(pid))) {',
    '          faultHits++; recordCount();',
    '          const err = new Error("EACCES: injected unreadable proc stat");',
    '          err.code = "EACCES";',
    '          throw err;',
    '        }',
    '        seen.add(pid);',
    '      }',
    '    }',
    '    return origRead.call(this, path, ...rest);',
    '  };',
    '  syncBuiltinESMExports();',
    '}',
    'if (activeTarget && process.platform === "darwin") {',
    '  const origLoad = Module._load;',
    '  Module._load = function patchedLoad(request, parent, isMain) {',
    '    const exp = origLoad.call(this, request, parent, isMain);',
    '    if (typeof request === "string" && request.endsWith("peercred.node") && exp && typeof exp.processStartTime === "function") {',
    '      const origStart = exp.processStartTime;',
    '      return new Proxy(exp, {',
    '        get(t, prop, recv) {',
    '          if (prop === "processStartTime") {',
    '            return (pid) => {',
    '              if (mode !== "inactive" && pid !== process.pid) {',
    '                if (mode === "at_spawn" || (mode === "after_first" && seen.has(pid))) {',
    '                  faultHits++; recordCount();',
    '                  return undefined;',
    '                }',
    '                seen.add(pid);',
    '              }',
    '              return origStart(pid);',
    '            };',
    '          }',
    '          return Reflect.get(t, prop, recv);',
    '        },',
    '      });',
    '    }',
    '    return exp;',
    '  };',
    '}',
  ].join("\n"), { mode: 0o600 });
  return hookPath;
};

interface DriverRun {
  code: number | null;
  stdout: string;
}

const runNodeDriver = (args: string[], extraEnv: Record<string, string>, timeoutMs = 10_000): Promise<DriverRun> =>
  new Promise((resolve) => {
    const child = trackOwned(spawn(process.execPath, args, {
      env: { ...baseChildEnv(), ...extraEnv },
      stdio: ["ignore", "pipe", "ignore"],
    }));
    let stdout = "";
    child.stdout?.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
    const timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill("SIGKILL"); } catch { /* Already exited. */ }
      }
    }, timeoutMs);
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: stdout.trim() });
    });
    child.once("error", () => {
      clearTimeout(timer);
      resolve({ code: null, stdout: stdout.trim() });
    });
  });

const parseLastJson = <T>(stdout: string): T | undefined => {
  const lines = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try { return JSON.parse(lines[i]!) as T; } catch { /* Keep scanning. */ }
  }
  return undefined;
};

const secondsOfIso = (iso: string | undefined): number | undefined => {
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(iso ?? "");
  if (!m || iso === "P" || iso === "PT") return undefined;
  return (Number(m[1] ?? 0) * 24 + Number(m[2] ?? 0)) * 3600 + Number(m[3] ?? 0) * 60 + Number(m[4] ?? 0);
};

/** Bounded self-exit snippet for disposable descendants: exits on stopFile, parent exit, or maxMs. */
const boundedSleeperCode = (startedFile: string, stopFile: string, maxMs: number, selfExitFile?: string, ignoreTerm = false): string => [
  'const fs = require("node:fs");',
  ignoreTerm ? 'process.on("SIGTERM", () => {});' : "",
  `fs.writeFileSync(${JSON.stringify(startedFile)}, String(process.pid));`,
  'const parent = process.ppid;',
  `setInterval(() => { if (process.ppid !== parent || fs.existsSync(${JSON.stringify(stopFile)})) process.exit(0); }, 25);`,
  selfExitFile
    ? `setTimeout(() => { fs.writeFileSync(${JSON.stringify(selfExitFile)}, "1"); process.exit(0); }, ${maxMs});`
    : `setTimeout(() => process.exit(0), ${maxMs});`,
].filter(Boolean).join(" ");

async function runCell1Clean(): Promise<void> {
  if (!isPosix) { notReachedOffOs(LABELS.c1Clean); return; }
  const startedFile = join(scratch, "c1-started");
  const script = `require("node:fs").writeFileSync(${JSON.stringify(startedFile)}, String(process.pid)); process.exit(0);`;
  const res = await runUpdaterWithLimit(process.execPath, ["-e", script], { stdio: "ignore", env: baseChildEnv() }, 5_000, 500);
  grade(LABELS.c1Clean, res.code === 0 && res.timedOut === false && existsSync(startedFile));
}

async function runCell2Timeout(): Promise<void> {
  if (!isPosix) { notReachedOffOs(LABELS.c2Timeout); return; }
  // The limit runs from spawn and cannot wait on the child, so it is long enough (3 s) for a loaded
  // machine to start node and write the started file; a child that never wrote it was not reached.
  const limitMs = 3000, graceMs = 200, sleepMs = 12_000;
  const runOne = async (tag: string, ignoreTerm: boolean) => {
    const started = join(scratch, `${tag}-started`), self = join(scratch, `${tag}-self`), stop = registerStopFile(join(scratch, `${tag}-stop`));
    const res = await runUpdaterWithLimit(
      process.execPath, ["-e", boundedSleeperCode(started, stop, sleepMs, self, ignoreTerm)], { stdio: "ignore", env: baseChildEnv() }, limitMs, graceMs,
    );
    triggerStopFile(stop);
    return { tag, res, started: existsSync(started), self: existsSync(self) };
  };
  const runs = [await runOne("c2a", false), await runOne("c2b", true)];
  const missing = runs.filter((r) => !r.started).map((r) => r.tag);
  if (missing.length) {
    notReachedOnOs(LABELS.c2Timeout);
    console.error(`    c2 not reached: ${missing.join(", ")} never wrote its started file before the limit ended it`);
    return;
  }
  const failedConditions = runs.flatMap((r) => [
    ...(r.res.timedOut ? [] : [`${r.tag}:not-timed-out`]),
    ...(r.res.code === null ? [] : [`${r.tag}:exit-code-${String(r.res.code)}`]),
    ...(r.self ? [`${r.tag}:ran-to-its-own-end`] : []),
  ]);
  if (failedConditions.length) console.error(`    c2 failed conditions: ${failedConditions.join(", ")}`);
  grade(LABELS.c2Timeout, failedConditions.length === 0);
}

async function runCell3aLateCloseExit(): Promise<void> {
  if (!isPosix) { notReachedOffOs(LABELS.c3aLateCloseExit); return; }
  const childStarted = join(scratch, "c3a-child-started");
  const gcStarted = join(scratch, "c3a-gc-started");
  const gcStop = registerStopFile(join(scratch, "c3a-gc-stop"));
  const gcScript = join(scratch, "c3a-gc.cjs");
  const childScript = join(scratch, "c3a-child.cjs");
  // Grandchild keeps inherited stdout/stderr open past limitMs, then self-exits cleanly.
  writeFileSync(gcScript, [
    'const fs = require("node:fs");',
    `fs.writeFileSync(${JSON.stringify(gcStarted)}, String(process.pid));`,
    `setInterval(() => { if (fs.existsSync(${JSON.stringify(gcStop)})) process.exit(0); }, 25).unref();`,
    'setTimeout(() => process.exit(0), 1100);',
  ].join("\n"), { mode: 0o600 });
  writeFileSync(childScript, [
    'const { spawn } = require("node:child_process");',
    'const { writeFileSync } = require("node:fs");',
    `writeFileSync(${JSON.stringify(childStarted)}, String(process.pid));`,
    `const gc = spawn(process.execPath, [${JSON.stringify(gcScript)}], { stdio: ["ignore", 1, 2] });`,
    'gc.unref();',
    'process.exit(0);',
  ].join("\n"), { mode: 0o600 });
  const res = await runUpdaterWithLimit(process.execPath, [childScript], { stdio: ["ignore", "pipe", "pipe"], env: baseChildEnv() }, 500, 300);
  const gcWait = Date.now() + 500;
  while (Date.now() < gcWait && !existsSync(gcStarted)) await delay(15);
  triggerStopFile(gcStop);
  if (!existsSync(childStarted) || !existsSync(gcStarted)) { notReachedOnOs(LABELS.c3aLateCloseExit); return; }
  grade(LABELS.c3aLateCloseExit, res.code === 0 && res.timedOut === false);
}

async function runCell3bLateCloseTimers(): Promise<void> {
  if (!isPosix) { notReachedOffOs(LABELS.c3bLateCloseTimers); return; }
  if (!existsSync(CHILD_DIST_JS) || !existsSync(LIFETIME_DIST_JS)) { notReachedOnOs(LABELS.c3bLateCloseTimers); return; }
  const childPidFile = join(scratch, "c3b-child.pid");
  const exitedFile = join(scratch, "c3b-exited");
  const gcStop = registerStopFile(join(scratch, "c3b-gc-stop"));
  const gcScript = join(scratch, "c3b-gc.cjs");
  const childScript = join(scratch, "c3b-child.cjs");
  const driver = join(scratch, "c3b-driver.mjs");
  writeFileSync(gcScript, [
    'const fs = require("node:fs");',
    `setInterval(() => { if (fs.existsSync(${JSON.stringify(gcStop)})) process.exit(0); }, 25);`,
    'setTimeout(() => process.exit(0), 3000);',
  ].join("\n"), { mode: 0o600 });
  writeFileSync(childScript, [
    'const { spawn } = require("node:child_process");',
    'const { writeFileSync } = require("node:fs");',
    `writeFileSync(${JSON.stringify(childPidFile)}, String(process.pid));`,
    `const gc = spawn(process.execPath, [${JSON.stringify(gcScript)}], { stdio: ["ignore", 1, 2] });`,
    'gc.unref();',
    'const parent = process.ppid;',
    'setInterval(() => { if (process.ppid !== parent) process.exit(0); }, 50).unref();',
    `process.on("SIGTERM", () => { writeFileSync(${JSON.stringify(exitedFile)}, "1"); process.exit(0); });`,
    'setTimeout(() => process.exit(0), 3000);',
  ].join("\n"), { mode: 0o600 });
  writeFileSync(driver, [
    'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
    'import { setTimeout as delay } from "node:timers/promises";',
    `import { runUpdaterWithLimit } from ${JSON.stringify(pathToFileURL(CHILD_DIST_JS).href)};`,
    `import { processBirth } from ${JSON.stringify(pathToFileURL(LIFETIME_DIST_JS).href)};`,
    `const p = runUpdaterWithLimit(process.execPath, [${JSON.stringify(childScript)}], { stdio: ["ignore", "pipe", "pipe"] }, 350, 8000);`,
    'let cPid = 0, cStart = undefined, ticksAfterGone = 0;',
    'const started = Date.now();',
    'const finish = async (payload) => {',
    `  try { writeFileSync(${JSON.stringify(gcStop)}, "stop\\n"); } catch {}`,
    '  console.log(JSON.stringify(payload));',
    '  await Promise.race([p.catch(() => {}), delay(1500)]);',
    '  process.exit(0);',
    '};',
    'const poll = setInterval(() => {',
    `  if (cPid <= 1 && existsSync(${JSON.stringify(childPidFile)})) {`,
    `    cPid = Number(readFileSync(${JSON.stringify(childPidFile)}, "utf8").trim());`,
    '    if (cPid > 1) cStart = processBirth(cPid);',
    '  }',
    `  if (existsSync(${JSON.stringify(exitedFile)}) && cPid > 1 && cStart !== undefined && processBirth(cPid) !== cStart) {`,
    '    ticksAfterGone++;',
    '    if (ticksAfterGone < 3) return;',
    '    const runnerTimers = process.getActiveResourcesInfo().filter((r) => r === "Timeout").length - 1;',
    '    clearInterval(poll);',
    '    void finish({ reached: true, runnerTimers });',
    '    return;',
    '  }',
    '  if (Date.now() - started > 2800) {',
    '    clearInterval(poll);',
    '    void finish({ reached: false, runnerTimers: -1 });',
    '  }',
    '}, 25);',
  ].join("\n"), { mode: 0o600 });
  const run = await runNodeDriver([driver], {}, 8_000);
  triggerStopFile(gcStop);
  const parsed = parseLastJson<{ reached: boolean; runnerTimers: number }>(run.stdout);
  if (!parsed || !parsed.reached) { notReachedOnOs(LABELS.c3bLateCloseTimers); return; }
  grade(LABELS.c3bLateCloseTimers, parsed.runnerTimers === 0);
}

async function runCell4aAnd4bBirth(hookPath: string): Promise<void> {
  if (!isPosix) {
    notReachedOffOs(LABELS.c4aBirthControl);
    notReachedOffOs(LABELS.c4bBirthTimeout);
    return;
  }
  if (!existsSync(CHILD_DIST_JS)) {
    notReachedOnOs(LABELS.c4aBirthControl);
    notReachedOnOs(LABELS.c4bBirthTimeout);
    return;
  }
  const hookUrl = pathToFileURL(hookPath).href;

  // 4a: birth hook installed but inactive -> clean exit and bounded timeout both green, 0 fault hits.
  const driverA = join(scratch, "c4a-driver.mjs");
  const countA = join(scratch, "c4a-faults.txt");
  const startedClean = join(scratch, "c4a-clean-started");
  const startedSlow = join(scratch, "c4a-slow-started");
  const stopSlow = registerStopFile(join(scratch, "c4a-slow-stop"));
  writeFileSync(driverA, [
    `import { runUpdaterWithLimit } from ${JSON.stringify(pathToFileURL(CHILD_DIST_JS).href)};`,
    `const clean = await runUpdaterWithLimit(process.execPath, ["-e", ${JSON.stringify(`require("node:fs").writeFileSync(${JSON.stringify(startedClean)}, String(process.pid)); process.exit(0);`)}], { stdio: "ignore" }, 5000, 200);`,
    `const slow = await runUpdaterWithLimit(process.execPath, ["-e", ${JSON.stringify(boundedSleeperCode(startedSlow, stopSlow, 4000))}], { stdio: "ignore" }, 150, 200);`,
    'console.log(JSON.stringify({ clean, slow }));',
  ].join("\n"), { mode: 0o600 });
  const runA = await runNodeDriver(["--import", hookUrl, driverA], {
    COTAL_TEST_HOOK_TARGET: driverA,
    COTAL_TEST_BIRTH_FAULT: "inactive",
    COTAL_TEST_FAULT_COUNT_FILE: countA,
  });
  triggerStopFile(stopSlow);
  const resA = parseLastJson<{ clean: { code: number | null; timedOut: boolean }; slow: { code: number | null; timedOut: boolean } }>(runA.stdout);
  const hitsA = readFaultCount(countA);
  if (!resA || !existsSync(startedClean) || !existsSync(startedSlow) || hitsA !== 0) {
    notReachedOnOs(LABELS.c4aBirthControl);
  } else {
    grade(
      LABELS.c4aBirthControl,
      resA.clean.code === 0 && resA.clean.timedOut === false && resA.slow.code === null && resA.slow.timedOut === true,
    );
  }

  // 4b: birth readable at spawn, injected unreadable before timeout -> must reject cleanly, not hang.
  const driverB = join(scratch, "c4b-driver.mjs");
  const countB = join(scratch, "c4b-faults.txt");
  const startedB = join(scratch, "c4b-started");
  const stopB = registerStopFile(join(scratch, "c4b-stop"));
  writeFileSync(driverB, [
    'import { writeFileSync } from "node:fs";',
    'import { setTimeout as delay } from "node:timers/promises";',
    `import { runUpdaterWithLimit } from ${JSON.stringify(pathToFileURL(CHILD_DIST_JS).href)};`,
    `const script = ${JSON.stringify(boundedSleeperCode(startedB, stopB, 2500))};`,
    'let outcome = "hung";',
    'const run = runUpdaterWithLimit(process.execPath, ["-e", script], { stdio: "ignore" }, 200, 200)',
    '  .then(() => { outcome = "resolved"; }, () => { outcome = "rejected"; });',
    'await Promise.race([run, delay(1500)]);',
    `try { writeFileSync(${JSON.stringify(stopB)}, "stop\\n"); } catch {}`,
    'console.log(JSON.stringify({ outcome }));',
    'process.exit(0);',
  ].join("\n"), { mode: 0o600 });
  const runB = await runNodeDriver(["--import", hookUrl, driverB], {
    COTAL_TEST_HOOK_TARGET: driverB,
    COTAL_TEST_BIRTH_FAULT: "after_first",
    COTAL_TEST_FAULT_COUNT_FILE: countB,
  });
  triggerStopFile(stopB);
  const resB = parseLastJson<{ outcome: string }>(runB.stdout);
  const hitsB = readFaultCount(countB);
  if (!resB || !existsSync(startedB) || hitsB < 1) {
    notReachedOnOs(LABELS.c4bBirthTimeout);
  } else {
    grade(LABELS.c4bBirthTimeout, resB.outcome === "rejected");
  }
}

interface RunnerCaseResult {
  exited: boolean;
  exitCode: number | undefined;
  faultHits: number;
  done: boolean | undefined;
  resultPresent: boolean;
  updaterRan: boolean;
  attempt: { failures?: unknown; result?: unknown } | undefined;
  /** child_process.spawn calls inside the runner, counted by the hook; -1 when unread. */
  spawns: number;
}

async function runLaunchdRunnerCase(
  hookPath: string,
  tag: string,
  faultMode: "inactive" | "at_spawn",
  sleepChild: boolean,
  receiptDeadline = handoffDeadline(3000),
  extraEnv: Record<string, string> = {},
  exitWaitMs = 6_000,
): Promise<RunnerCaseResult> {
  const dir = join(scratch, tag);
  const home = join(dir, "home");
  const cotal = join(home, ".cotal");
  const xdg = join(dir, "xdg");
  const tmp = join(dir, "tmp");
  mkPrivate(dir, home, cotal, xdg, tmp);

  const label = `ai.cotal.update.${randomBytes(16).toString("hex")}`;
  const updaterPath = join(dir, "fake-updater.cjs");
  const updaterRanFile = join(dir, "updater.ran");
  const updaterStop = registerStopFile(join(dir, "updater.stop"));
  const exitFile = join(dir, "runner-exit.json");
  const spawnFile = join(dir, "spawn-count.txt");
  const countFile = join(dir, "fault-count.txt");
  const launcherPath = join(dir, "orphan-launcher.cjs");

  const updaterSource = sleepChild
    ? boundedSleeperCode(updaterRanFile, updaterStop, 2000)
    : `require("node:fs").writeFileSync(${JSON.stringify(updaterRanFile)}, String(process.pid)); process.exit(0);`;
  writeFileSync(updaterPath, `${updaterSource}\n`, { mode: 0o600 });

  const argv = [process.execPath, RUNNER_DIST_JS, label, updaterPath];
  const plistPath = join(cotal, `${label}.plist`);
  const runnerEnv: NodeJS.ProcessEnv = {
    ...baseChildEnv(),
    HOME: home,
    COTAL_HOME: cotal,
    XDG_CONFIG_HOME: xdg,
    TMPDIR: tmp,
    NODE_OPTIONS: `--import=${pathToFileURL(hookPath).href}`,
    COTAL_TEST_HOOK_TARGET: RUNNER_DIST_JS,
    COTAL_TEST_WAIT_PPID1: "1",
    COTAL_TEST_BIRTH_FAULT: faultMode,
    COTAL_TEST_FAULT_COUNT_FILE: countFile,
    COTAL_TEST_RUNNER_EXIT_FILE: exitFile,
    COTAL_TEST_SPAWN_COUNT_FILE: spawnFile,
    ...extraEnv,
  };
  const plistText = renderUpdateLaunchAgent(label, argv, runnerEnv);
  const sha256 = createHash("sha256").update(plistText).digest("hex");
  writeFileSync(plistPath, plistText, { mode: 0o600 });
  writeFileSync(join(cotal, "update-attempt.json"), `${JSON.stringify({ version: "99.0.0", failures: 0, result: "due", next: 0 })}\n`, { mode: 0o600 });
  writeFileSync(
    join(cotal, "update-launchd.json"),
    `${JSON.stringify({ label, source: plistPath, sha256, argv, failures: 0, limitMs: 3000, deadline: receiptDeadline })}\n`,
    { mode: 0o600 },
  );

  // Double-fork so the runner is reparented to PID 1 on macOS (synthetic receipt, not native launchd).
  writeFileSync(launcherPath, [
    'const { spawn } = require("node:child_process");',
    `const child = spawn(process.execPath, ${JSON.stringify([RUNNER_DIST_JS, label, updaterPath])}, { detached: true, stdio: "ignore", env: process.env });`,
    'child.unref();',
    'process.exit(0);',
  ].join("\n"), { mode: 0o600 });

  const launchChild = trackOwned(spawn(process.execPath, [launcherPath], { env: runnerEnv, stdio: "ignore" }));
  await new Promise<void>((resolve) => { launchChild.once("close", () => resolve()); launchChild.once("error", () => resolve()); });

  const deadline = Date.now() + exitWaitMs;
  while (Date.now() < deadline && !existsSync(exitFile)) await delay(25);
  triggerStopFile(updaterStop);

  const exited = existsSync(exitFile);
  let exitCode: number | undefined;
  if (exited) {
    try { exitCode = (JSON.parse(readFileSync(exitFile, "utf8")) as { code?: number }).code; } catch { exitCode = undefined; }
  }
  const faultHits = readFaultCount(countFile);
  const prevCotal = process.env.COTAL_HOME;
  process.env.COTAL_HOME = cotal;
  let result: ReturnType<typeof readLaunchUpdateResult>;
  try { result = readLaunchUpdateResult(); }
  catch { result = undefined; }
  finally {
    if (prevCotal === undefined) delete process.env.COTAL_HOME;
    else process.env.COTAL_HOME = prevCotal;
  }
  let attempt: RunnerCaseResult["attempt"];
  try { attempt = JSON.parse(readFileSync(join(cotal, "update-attempt.json"), "utf8")) as RunnerCaseResult["attempt"]; } catch { attempt = undefined; }
  return { exited, exitCode, faultHits, done: result?.done, resultPresent: result !== undefined, updaterRan: existsSync(updaterRanFile), attempt, spawns: readFaultCount(spawnFile) };
}

async function runCell4cAnd4dMacRunner(hookPath: string): Promise<void> {
  if (!isMac) {
    notReachedOffOs(LABELS.c4cRunnerControl);
    notReachedOffOs(LABELS.c4dRunnerCustody);
    return;
  }
  if (!existsSync(RUNNER_DIST_JS)) {
    notReachedOnOs(LABELS.c4cRunnerControl);
    notReachedOnOs(LABELS.c4dRunnerCustody);
    return;
  }
  const ctrl = await runLaunchdRunnerCase(hookPath, "c4c-runner-ctrl", "inactive", false);
  if (!ctrl.exited || ctrl.exitCode === undefined) fail(LABELS.c4cRunnerControl);
  else if (ctrl.faultHits !== 0 || !ctrl.resultPresent) notReachedOnOs(LABELS.c4cRunnerControl);
  else grade(LABELS.c4cRunnerControl, ctrl.exitCode === 0 && ctrl.done === true && ctrl.updaterRan);

  const fault = await runLaunchdRunnerCase(hookPath, "c4d-runner-fault", "at_spawn", true);
  if (!fault.exited || fault.exitCode === undefined) fail(LABELS.c4dRunnerCustody);
  else if (fault.faultHits < 1 || !fault.resultPresent) notReachedOnOs(LABELS.c4dRunnerCustody);
  else grade(LABELS.c4dRunnerCustody, fault.exitCode === 1 && fault.done === false);
}

async function runCell5aAnd5bKill(): Promise<void> {
  if (!isPosix) {
    notReachedOffOs(LABELS.c5aKillControl);
    notReachedOffOs(LABELS.c5bKillThrow);
    return;
  }
  if (!existsSync(CHILD_DIST_JS)) {
    notReachedOnOs(LABELS.c5aKillControl);
    notReachedOnOs(LABELS.c5bKillThrow);
    return;
  }
  const runKillCase = async (tag: string, active: boolean) => {
    const driver = join(scratch, `${tag}-driver.mjs`);
    const startedFile = join(scratch, `${tag}-started`);
    const stopFile = registerStopFile(join(scratch, `${tag}-stop`));
    // The limit runs from spawn and cannot wait on the child, so it is long enough (3 s) for a loaded
    // machine to start node and write the started file; the sleeper outlives it (12 s), and the
    // driver waits past the limit and grace (6 s) before calling an unsettled run hung.
    writeFileSync(driver, [
      'import { writeFileSync } from "node:fs";',
      'import { setTimeout as delay } from "node:timers/promises";',
      `import { runUpdaterWithLimit } from ${JSON.stringify(pathToFileURL(CHILD_DIST_JS).href)};`,
      'const realKill = process.kill.bind(process);',
      `const active = ${JSON.stringify(active)};`,
      'let uncaught = 0, faultHits = 0;',
      'process.on("uncaughtException", () => { uncaught++; });',
      'process.kill = function patchedKill(pid, sig) {',
      '  if (active && pid !== process.pid && (sig === "SIGTERM" || sig === "SIGKILL")) {',
      '    faultHits++;',
      '    const err = new Error("EPERM: injected signal failure");',
      '    err.code = "EPERM";',
      '    throw err;',
      '  }',
      '  return realKill(pid, sig);',
      '};',
      `const script = ${JSON.stringify(boundedSleeperCode(startedFile, stopFile, 12_000))};`,
      'let outcome = "hung", exitResult = null;',
      'const p = runUpdaterWithLimit(process.execPath, ["-e", script], { stdio: "ignore" }, 3000, 150)',
      '  .then((r) => { outcome = "resolved"; exitResult = r; }, () => { outcome = "rejected"; });',
      'await Promise.race([p, delay(6000)]);',
      `try { writeFileSync(${JSON.stringify(stopFile)}, "stop\\n"); } catch {}`,
      'console.log(JSON.stringify({ outcome, exitResult, uncaught, faultHits }));',
      'process.exit(0);',
    ].join("\n"), { mode: 0o600 });
    const run = await runNodeDriver([driver], {}, 20_000);
    triggerStopFile(stopFile);
    return {
      started: existsSync(startedFile),
      parsed: parseLastJson<{ outcome: string; exitResult: { code: number | null; timedOut: boolean } | null; uncaught: number; faultHits: number }>(run.stdout),
    };
  };

  // Which precondition was missing, as a fixed label, so the next unreached line says so.
  const missingLabel = (r: { parsed?: { faultHits: number }; started: boolean }) =>
    !r.parsed ? "no-driver-result" : !r.started ? "child-never-wrote-started-file" : "fault-hook-count-wrong";
  const ctrl = await runKillCase("c5a", false);
  if (!ctrl.parsed || !ctrl.started || ctrl.parsed.faultHits !== 0) { notReachedOnOs(LABELS.c5aKillControl); console.error(`    c5a not reached: ${missingLabel(ctrl)}`); }
  else {
    grade(
      LABELS.c5aKillControl,
      ctrl.parsed.uncaught === 0 && ctrl.parsed.outcome === "resolved"
        && ctrl.parsed.exitResult?.timedOut === true && ctrl.parsed.exitResult?.code === null,
    );
  }

  const fault = await runKillCase("c5b", true);
  if (!fault.parsed || !fault.started || fault.parsed.faultHits < 1) { notReachedOnOs(LABELS.c5bKillThrow); console.error(`    c5b not reached: ${missingLabel(fault)}`); }
  else grade(LABELS.c5bKillThrow, fault.parsed.uncaught === 0 && fault.parsed.outcome === "rejected");
}

function runCell6aMacPure(): void {
  const plist = renderUpdateLaunchAgent(`ai.cotal.update.${"a".repeat(32)}`, ["/node", "/runner.js", "label", "/cotal.js"], { PATH: "/bin", HOME: "/private" });
  const plistOk = plist.includes("<key>Label</key>") && plist.includes("<key>KeepAlive</key><false/>") && plist.includes("<key>RunAtLoad</key><true/>");
  const dispOk = launchUpdateDisposition(4242, true, false, false) === "pending"
    && launchUpdateDisposition(undefined, false, false, false) === "failed"
    && launchUpdateDisposition(undefined, false, true, false) === "completed"
    && launchUpdateDisposition(4242, true, false, true) === "failed";
  grade(LABELS.c6aMacPure, plistOk && dispOk);
}

interface MacCleanResult {
  reached: boolean;
  faultHits: number;
  threw: boolean;
  errName: string;
  err: string;
  receiptSame: boolean;
  resultSame: boolean;
  attemptSame: boolean;
}

async function runCell6bAnd6cMacClean(hookPath: string): Promise<void> {
  if (!isMac) {
    notReachedOffOs(LABELS.c6bMacCleanControl);
    notReachedOffOs(LABELS.c6cMacCleanUnknown);
    return;
  }
  if (!existsSync(LAUNCHD_DIST_JS)) {
    notReachedOnOs(LABELS.c6bMacCleanControl);
    notReachedOnOs(LABELS.c6cMacCleanUnknown);
    return;
  }
  const runCleanCase = async (tag: string, faultMode: "inactive" | "at_spawn"): Promise<MacCleanResult> => {
    const dir = join(scratch, tag);
    const cotal = join(dir, "cotal");
    mkPrivate(dir, cotal);
    const sleeperStarted = join(dir, "sleeper.started");
    const sleeperStop = registerStopFile(join(dir, "sleeper.stop"));
    const sleeper = trackOwned(spawn(process.execPath, ["-e", boundedSleeperCode(sleeperStarted, sleeperStop, 15_000)], { stdio: "ignore", env: baseChildEnv() }));
    const sleeperPid = sleeper.pid;
    const sleeperStart = sleeperPid !== undefined ? safeBirth(sleeperPid) : undefined;
    if (sleeperPid === undefined || sleeperStart === undefined) {
      return { reached: false, faultHits: -1, threw: false, errName: "", err: "", receiptSame: false, resultSame: false, attemptSame: false };
    }
    try {
      const label = `ai.cotal.update.${randomBytes(16).toString("hex")}`;
      const argv = [process.execPath, RUNNER_DIST_JS, label, join(dir, "cotal.js")];
      const plistPath = join(cotal, `${label}.plist`);
      const plistText = renderUpdateLaunchAgent(label, argv, { PATH: "/bin", HOME: dir });
      const sha256 = createHash("sha256").update(plistText).digest("hex");
      const deadline = Date.now() - 60_000;
      writeFileSync(plistPath, plistText, { mode: 0o600 });
      const attemptBefore = `${JSON.stringify({ version: "99.0.0", failures: 0, result: "updating", next: Date.now() + 3_600_000 })}\n`;
      const receiptBefore = `${JSON.stringify({ label, source: plistPath, sha256, argv, failures: 0, limitMs: 1000, deadline })}\n`;
      const receiptFile = join(cotal, "update-launchd.json");
      const resultFile = join(cotal, "update-launchd-result.json");
      const attemptFile = join(cotal, "update-attempt.json");
      const countFile = join(dir, "fault-count.txt");
      writeFileSync(attemptFile, attemptBefore, { mode: 0o600 });
      writeFileSync(receiptFile, receiptBefore, { mode: 0o600 });
      writeFileSync(resultFile, `${JSON.stringify({ pid: sleeperPid, start: sleeperStart, done: false })}\n`, { mode: 0o600 });
      const driver = join(dir, "clean-driver.mjs");
      writeFileSync(driver, [
        `import { cleanLaunchUpdate } from ${JSON.stringify(pathToFileURL(LAUNCHD_DIST_JS).href)};`,
        'let threw = false, value = "", errName = "", err = "";',
        'try { value = cleanLaunchUpdate(); } catch (e) { threw = true; errName = e instanceof Error ? e.name : ""; err = e instanceof Error ? e.message : String(e); }',
        'console.log(JSON.stringify({ threw, value, errName, err }));',
      ].join("\n"), { mode: 0o600 });
      const run = await runNodeDriver(["--import", pathToFileURL(hookPath).href, driver], {
        COTAL_HOME: cotal,
        COTAL_TEST_HOOK_TARGET: driver,
        COTAL_TEST_BIRTH_FAULT: faultMode,
        COTAL_TEST_FAULT_COUNT_FILE: countFile,
      });
      const parsed = parseLastJson<{ threw: boolean; value: string; errName: string; err: string }>(run.stdout);
      const unavailable = parsed !== undefined && /cannot inspect updater job|launchd job list/.test(parsed.err);
      const faultHits = readFaultCount(countFile);
      const receiptRawAfter = existsSync(receiptFile) ? readFileSync(receiptFile, "utf8") : "";
      const receiptAfter = receiptRawAfter
        ? JSON.parse(receiptRawAfter) as { label?: string; source?: string; sha256?: string; argv?: string[]; failures?: number; limitMs?: number; deadline?: number }
        : undefined;
      const resultAfter = existsSync(resultFile) ? JSON.parse(readFileSync(resultFile, "utf8")) as { pid?: number; start?: string; done?: boolean } : undefined;
      const attemptAfter = existsSync(attemptFile) ? readFileSync(attemptFile, "utf8") : "";
      const receiptSame = receiptRawAfter === receiptBefore
        && receiptAfter?.label === label
        && receiptAfter?.source === plistPath
        && receiptAfter?.sha256 === sha256
        && JSON.stringify(receiptAfter?.argv) === JSON.stringify(argv)
        && receiptAfter?.failures === 0
        && receiptAfter?.limitMs === 1000
        && receiptAfter?.deadline === deadline;
      return {
        reached: parsed !== undefined && !unavailable,
        faultHits,
        threw: parsed?.threw ?? false,
        errName: parsed?.errName ?? "",
        err: parsed?.err ?? "",
        receiptSame,
        resultSame: resultAfter?.pid === sleeperPid && resultAfter?.start === sleeperStart && resultAfter?.done === false,
        attemptSame: attemptAfter === attemptBefore,
      };
    } finally {
      triggerStopFile(sleeperStop);
      if (sleeper.exitCode === null && sleeper.signalCode === null) {
        try { sleeper.kill("SIGKILL"); } catch { /* Already exited. */ }
      }
    }
  };

  const ctrl = await runCleanCase("c6b-ctrl", "inactive");
  if (!ctrl.reached || ctrl.faultHits !== 0) notReachedOnOs(LABELS.c6bMacCleanControl);
  else {
    grade(
      LABELS.c6bMacCleanControl,
      ctrl.threw && ctrl.errName === "Error" && ctrl.err === "updater runner is still present after native removal"
        && ctrl.receiptSame && ctrl.resultSame && ctrl.attemptSame,
    );
  }

  const fault = await runCleanCase("c6c-fault", "at_spawn");
  if (!fault.reached || fault.faultHits < 1) notReachedOnOs(LABELS.c6cMacCleanUnknown);
  else {
    const exactCustodyError = fault.errName === "Error" && (
      fault.err === "updater runner is still present after native removal"
      || /^updater runner .*?(?:still present|cannot be (?:read|confirmed|verified)|not confirmed|unavailable|unreadable)$/.test(fault.err)
    );
    grade(LABELS.c6cMacCleanUnknown, fault.threw && exactCustodyError && fault.receiptSame && fault.resultSame && fault.attemptSame);
  }
}

const MANAGER_TASK_BEFORE = '<?xml version="1.0" encoding="UTF-16"?><Task version="1.3" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task"><RegistrationInfo><Description>Cotal one-shot automatic update</Description></RegistrationInfo><Triggers/><Principals><Principal id="Author"><UserId>S-1-5-21-123</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals><Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><ExecutionTimeLimit>PT0S</ExecutionTimeLimit><AllowStartOnDemand>true</AllowStartOnDemand></Settings><Actions Context="Author"><Exec><Command>C:\\node.exe</Command><Arguments>&quot;C:\\manager start.js&quot; C:\\private\\manager.json cotal-manager-unit</Arguments><WorkingDirectory>C:\\private</WorkingDirectory></Exec></Actions></Task>';

function runCell7WinPure(): void {
  const autoXml = renderAutomaticUpdateTask("S-1-5-21-123", ["C:\\node.exe", "C:\\entry.js", "a".repeat(32), "C:\\private"], "C:\\private").subarray(2).toString("utf16le");
  const limitIso = /<ExecutionTimeLimit>([^<]*)<\/ExecutionTimeLimit>/.exec(autoXml)?.[1];
  const limitSec = secondsOfIso(limitIso);
  // Exactly the hand-off limit: at least 30 minutes, and no more than that.
  const autoOk = autoXml.includes("<Settings>") && limitSec === 30 * 60;

  const mgrBytes = renderWindowsUpdateTask("S-1-5-21-123", ["C:\\node.exe", "C:\\manager start.js", "C:\\private\\manager.json", "cotal-manager-unit"], "C:\\private", "PT0S");
  const mgrOk = mgrBytes.equals(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(MANAGER_TASK_BEFORE, "utf16le")]));

  const winDir = join(scratch, "c7-win-receipts");
  mkPrivate(winDir);
  const prevCotal = process.env.COTAL_HOME;
  process.env.COTAL_HOME = winDir;
  let receiptsOk = false;
  try {
    const nonce = "a".repeat(32);
    const name = `cotal-update-${nonce}`;
    const base = {
      v: 1,
      nonce,
      name,
      source: join(winDir, `${name}.xml`),
      sha256: "b".repeat(64),
      argv: ["C:\\node.exe", "C:\\runner.js", nonce, winDir],
      bootId: 1,
      failures: 0,
      revoked: false,
      env: {},
    };
    const file = join(winDir, "update-windows.json");
    const dl = handoffDeadline(UPDATE_HANDOFF_LIMIT_MS);
    writeFileSync(file, `${JSON.stringify({ ...base, limitMs: UPDATE_HANDOFF_LIMIT_MS, deadline: dl })}\n`, { mode: 0o600 });
    const bounded = readWindowsUpdate();
    let halfA = false;
    writeFileSync(file, `${JSON.stringify({ ...base, limitMs: UPDATE_HANDOFF_LIMIT_MS })}\n`, { mode: 0o600 });
    try { readWindowsUpdate(); } catch { halfA = true; }
    let halfB = false;
    writeFileSync(file, `${JSON.stringify({ ...base, deadline: dl })}\n`, { mode: 0o600 });
    try { readWindowsUpdate(); } catch { halfB = true; }
    writeFileSync(file, `${JSON.stringify(base)}\n`, { mode: 0o600 });
    const legacy = readWindowsUpdate();
    receiptsOk = bounded?.limitMs === UPDATE_HANDOFF_LIMIT_MS && bounded?.deadline === dl
      && halfA && halfB && legacy !== undefined && legacy.limitMs === undefined && legacy.deadline === undefined;
  } catch {
    receiptsOk = false;
  } finally {
    if (prevCotal === undefined) delete process.env.COTAL_HOME;
    else process.env.COTAL_HOME = prevCotal;
  }
  grade(LABELS.c7WinPure, autoOk && mgrOk && receiptsOk);
}

interface WinCleanResult {
  reached: boolean;
  outcome: string;
  nonce: string;
  bootId: number;
  pausedBeforeNonce: string | undefined;
  pausedAfterNonce: string | undefined;
  pausedAfterBoot: number | undefined;
  receiptHeld: boolean;
  attemptSame: boolean;
  receiptGone: boolean;
  attemptAfter: { failures?: unknown; result?: unknown; next?: unknown } | undefined;
}

async function runWinCleanCase(tag: string, deadline: number, seedPause: boolean, drive: (dir: string) => Promise<string> = async () => cleanWindowsUpdate()): Promise<WinCleanResult> {
  const dir = join(scratch, tag);
  mkPrivate(dir);
  const native = win32ProcessBinding();
  const bootId = native.bootId();
  const sid = native.userSid();

  // Spawn and let a real disposable child self-exit so owner carries a genuine dead Windows process identity.
  const child = trackOwned(spawn(process.execPath, ["-e", "setTimeout(() => process.exit(0), 150)"], { stdio: "ignore", env: baseChildEnv() }));
  const deadPid = child.pid;
  const deadStart = deadPid !== undefined ? native.creationToken(deadPid) : undefined;
  await new Promise<void>((resolve) => { child.once("close", () => resolve()); child.once("error", () => resolve()); });
  if (deadPid === undefined || deadStart === undefined) {
    return { reached: false, outcome: "", nonce: "", bootId, pausedBeforeNonce: undefined, pausedAfterNonce: undefined, pausedAfterBoot: undefined, receiptHeld: false, attemptSame: false, receiptGone: false, attemptAfter: undefined };
  }

  const nonce = randomBytes(16).toString("hex");
  const name = `cotal-update-${nonce}`;
  const source = join(dir, `${name}.xml`);
  const argv = [process.execPath, join(dir, "runner.js"), nonce, dir];
  const bytes = renderAutomaticUpdateTask(sid, argv, dir);
  writeFileSync(source, bytes, { mode: 0o600 });
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const attemptFile = join(dir, "update-attempt.json");
  const receiptFile = join(dir, "update-windows.json");
  const attemptBefore = `${JSON.stringify({ version: "99.0.0", failures: 0, result: "updating to 99.0.0", next: Date.now() + 3_600_000 })}\n`;
  writeFileSync(attemptFile, attemptBefore, { mode: 0o600 });
  writeFileSync(
    receiptFile,
    `${JSON.stringify({
      v: 1, nonce, name, source, sha256, argv, bootId, failures: 0, revoked: false, env: {},
      owner: { pid: deadPid, start: deadStart, bootId }, drained: false, done: false,
      limitMs: UPDATE_HANDOFF_LIMIT_MS, deadline,
    })}\n`,
    { mode: 0o600 },
  );
  if (seedPause) {
    writeFileSync(join(dir, "update-windows-paused.json"), `${JSON.stringify({ v: 1, nonce, bootId })}\n`, { mode: 0o600 });
  }

  const prevCotal = process.env.COTAL_HOME;
  process.env.COTAL_HOME = dir;
  try {
    const pausedBeforeNonce = readWindowsUpdatePause()?.nonce;
    let outcome: string;
    try { outcome = await drive(dir); } catch { outcome = "threw"; }
    const receiptAfter = existsSync(receiptFile)
      ? JSON.parse(readFileSync(receiptFile, "utf8")) as { nonce?: string; revoked?: boolean; drained?: boolean }
      : undefined;
    const pausedAfter = readWindowsUpdatePause();
    const attemptAfter = existsSync(attemptFile) ? readFileSync(attemptFile, "utf8") : "";
    let parsedAttempt: WinCleanResult["attemptAfter"];
    try { parsedAttempt = JSON.parse(attemptAfter) as WinCleanResult["attemptAfter"]; } catch { parsedAttempt = undefined; }
    return {
      receiptGone: !existsSync(receiptFile),
      attemptAfter: parsedAttempt,
      reached: true,
      outcome,
      nonce,
      bootId,
      pausedBeforeNonce,
      pausedAfterNonce: pausedAfter?.nonce,
      pausedAfterBoot: pausedAfter?.bootId,
      receiptHeld: receiptAfter?.nonce === nonce && receiptAfter?.revoked === true && receiptAfter?.drained === false,
      attemptSame: attemptAfter === attemptBefore,
    };
  } finally {
    if (prevCotal === undefined) delete process.env.COTAL_HOME;
    else process.env.COTAL_HOME = prevCotal;
  }
}

/** The owner's rule: an update hand-off never ends in a state that stays paused or pending for good.
 *  A helper that is gone, undrained, past its receipt's deadline (Task Scheduler's limit or the
 *  daemon's stop ended it) has proved no drain, so the attempt stays paused on its receipt (nonce and
 *  hold kept, nothing re-admitted) but is counted once, recorded under the existing interrupted
 *  sentence, with its recheck at most an hour out; a second cleanup moves neither. */
async function runCell8cWinExpiredRetries(): Promise<void> {
  if (!isWin) { notReachedOffOs(LABELS.c8cWinExpiredRetries); return; }
  const before = Date.now();
  let second: { outcome: string; attempt: string } | undefined;
  const r = await runWinCleanCase("c8c-win-expired-retries", Date.now() - 60_000, false, async (dir) => {
    const first = cleanWindowsUpdate();
    const attemptFile = join(dir, "update-attempt.json");
    const once = readFileSync(attemptFile, "utf8");
    let again: string;
    try { again = cleanWindowsUpdate(); } catch { again = "threw"; }
    second = { outcome: again, attempt: readFileSync(attemptFile, "utf8") === once ? "same" : "moved" };
    return first;
  });
  if (!r.reached || !second) { notReachedOnOs(LABELS.c8cWinExpiredRetries); return; }
  const a = r.attemptAfter;
  console.log(`    c8c outcome=${r.outcome}>${second.outcome}, receipt=${r.receiptHeld ? "held" : r.receiptGone ? "removed" : "changed"}, pause=${r.pausedAfterNonce === r.nonce ? "same-nonce" : "none"}, failures=${String(a?.failures)}, second-attempt=${second.attempt}`);
  grade(LABELS.c8cWinExpiredRetries, r.outcome === "paused" && second.outcome === "paused" && r.receiptHeld && r.pausedAfterNonce === r.nonce
    && a?.failures === 1 && a.result === HANDOFF_INTERRUPTED && second.attempt === "same"
    && typeof a.next === "number" && a.next > before && a.next <= Date.now() + UPDATE_HOUR_MS);
}

/** The reviewer's finding in automaticUpdates' Windows hand-off settlement: the paused path persists the in-memory
 *  attempt it held before cleanup, which can overwrite the timeout cleanup just counted. Drives the
 *  daemon's own loop (built auto-update.js, mocked interval) over an expired undrained receipt for
 *  two ticks: the counted timeout must survive the first tick's persist, and the second tick must
 *  move neither the count nor the recheck time. */
type AttemptReading = { failures?: unknown; result?: unknown; next?: unknown; taskChecks?: unknown; injected?: unknown; prepares?: unknown; registryChecked?: unknown;
  /** The daemon's own status() as read after the tick: what a person sees. */
  status?: { automatic?: unknown; lastResult?: unknown; nextAttempt?: unknown; failures?: unknown } };
/** Drives the daemon's own loop (built auto-update.js, node:test mocked interval) in COTAL_HOME `dir`
 *  for `count` ticks and returns update-attempt.json as read after each, with `taskChecks`: how many
 *  Task Scheduler checks of the receipt's task (PowerShell calls carrying COTAL_UPDATE_TASK) the
 *  daemon had made by then. Each tick of the loop settles the hand-off through cleanWindowsUpdate,
 *  which checks the task, so a count that rises on every tick shows that tick ran. Undefined if not
 *  driven. */
async function driveWindowsDaemon(dir: string, count: number, extraEnv: Record<string, string> = {}, failFirstCustodyRead = false): Promise<AttemptReading[] | undefined> {
  const autoUpdate = join(DIST_DAEMON, "auto-update.js");
  const driver = join(dir, "daemon-driver.mjs");
  writeFileSync(driver, [
    "import { existsSync, readFileSync } from 'node:fs';",
    "import { join } from 'node:path';",
    "import { mock } from 'node:test';",
    "import { setTimeout as delay } from 'node:timers/promises';",
    "import cp from 'node:child_process';",
    "import { syncBuiltinESMExports } from 'node:module';",
    // Counted before auto-update.js and its imports are loaded, so their bindings see the wrapper.
    "let taskChecks = 0, injected = 0;",
    // Optionally, the first check of a custody record's protection (a PowerShell call carrying
    // COTAL_UPDATE_FILE) fails once, as a transient observation failure would.
    `let failNext = ${failFirstCustodyRead ? "true" : "false"};`,
    "const origExec = cp.execFileSync;",
    "cp.execFileSync = function counted(file, args, options) { if (failNext && options?.env?.COTAL_UPDATE_FILE) { failNext = false; injected++; throw new Error('injected transient observation failure'); } if (options?.env?.COTAL_UPDATE_TASK) taskChecks++; return origExec.apply(this, arguments); };",
    "syncBuiltinESMExports();",
    `const { automaticUpdates } = await import(${JSON.stringify(pathToFileURL(autoUpdate).href)});`,
    "let prepares = 0;",
    "const read = () => ({ ...JSON.parse(readFileSync(join(process.env.COTAL_HOME, 'update-attempt.json'), 'utf8')), taskChecks, injected, prepares, registryChecked: existsSync(join(process.env.COTAL_HOME, 'update-check.json')) });",
    "mock.timers.enable({ apis: ['setInterval'] });",
    "const updater = automaticUpdates({ version: '1.0.0', eligible: () => true, prepare: async () => { prepares++; throw new Error('unexpected update'); }, abort: async () => {}, report: () => {} });",
    "const ticks = [];",
    "try {",
    // A tick is done when its task checks have risen and then held still for a second.
    // A tick that hit the injected failure ends without any task check; it is done once the failure fired.
    `  for (let i = 0; i < ${count}; i++) { const before = taskChecks, injectedBefore = injected; mock.timers.tick(30_000); const end = Date.now() + 60_000; let last = -1, still = 0;`,
    "    while (Date.now() < end && still < 20) { await delay(50); const moved = taskChecks > before || injected > injectedBefore; if (moved && taskChecks + injected === last) still++; else { still = 0; last = taskChecks + injected; } }",
    "    const shown = updater.status(); ticks.push({ ...read(), status: { automatic: shown.automatic, lastResult: shown.lastResult, nextAttempt: shown.nextAttempt ?? null, failures: shown.failures } }); }",
    "} finally { await updater.close(); mock.timers.reset(); }",
    "console.log(JSON.stringify({ ticks }));",
  ].join("\n"), { mode: 0o600 });
  const run = await runNodeDriver([driver], { COTAL_HOME: dir, ...extraEnv }, 150_000);
  const readings = parseLastJson<{ ticks: AttemptReading[] }>(run.stdout)?.ticks;
  return readings?.length === count ? readings : undefined;
}

async function runCell8eWinDaemonKeepsCount(): Promise<void> {
  const label = LABELS.c8eWinDaemonKeepsCount;
  if (!isWin) { notReachedOffOs(label); return; }
  if (!existsSync(join(DIST_DAEMON, "auto-update.js"))) { notReachedOnOs(label); return; }
  let ticks: AttemptReading[] | undefined;
  const r = await runWinCleanCase("c8e-win-daemon", Date.now() - 60_000, false, async (dir) => {
    ticks = await driveWindowsDaemon(dir, 2);
    return ticks ? "driven" : "not-driven";
  });
  if (!r.reached || r.outcome !== "driven" || !ticks) { notReachedOnOs(label); return; }
  const [first, second] = ticks as [AttemptReading, AttemptReading];
  // Two real executions of the loop: the task was checked during the first tick and again during the second.
  const ran = typeof first.taskChecks === "number" && typeof second.taskChecks === "number" && first.taskChecks > 0 && second.taskChecks > first.taskChecks;
  if (!ran) { notReachedOnOs(label); console.error(`    (c8e: the daemon loop was not seen running twice: task-checks ${String(first.taskChecks)}, ${String(second.taskChecks)})`); return; }
  console.log(`    c8e task-checks=${first.taskChecks}>${second.taskChecks}, tick1 failures=${String(first.failures)} interrupted-text=${first.result === HANDOFF_INTERRUPTED ? "yes" : "no"} next=${first.next === Number.MAX_SAFE_INTEGER ? "never" : "set"}; tick2 failures=${String(second.failures)} next-${second.next === first.next ? "same" : "moved"}`);
  grade(label, first.failures === 1 && first.result === HANDOFF_INTERRUPTED && typeof first.next === "number" && first.next < Number.MAX_SAFE_INTEGER
    && second.failures === 1 && second.next === first.next && r.receiptHeld && r.pausedAfterNonce === r.nonce);
}

/** The reviewer's limit 1: a helper whose own wait ended with no updater exit drains, records the
 *  shared timeout text with its counted failure, and completes its receipt as drained and not done,
 *  well before the receipt's outer deadline. Cleanup of that receipt before the deadline must keep
 *  the helper's recorded timeout text and count; it may not replace it with the generic interruption. */
async function runCell8gWinDrainedTimeoutText(): Promise<void> {
  const label = LABELS.c8gWinDrainedTimeoutText;
  if (!isWin) { notReachedOffOs(label); return; }
  const outerDeadline = Date.now() + 60_000;
  let cleanedAt = Number.POSITIVE_INFINITY;
  const r = await runWinCleanCase("c8g-win-drained-timeout", outerDeadline, false, async (dir) => {
    const receiptFile = join(dir, "update-windows.json");
    const receipt = JSON.parse(readFileSync(receiptFile, "utf8")) as Record<string, unknown>;
    // What the helper's finally writes after a drained timeout: drained, not done, revoked.
    writeFileSync(receiptFile, `${JSON.stringify({ ...receipt, revoked: true, drained: true, done: false })}\n`, { mode: 0o600 });
    // What the helper's failure handler writes: one counted failure under the shared timeout text.
    writeFileSync(join(dir, "update-attempt.json"), `${JSON.stringify({ version: "99.0.0", failures: 1, result: handoffLimit.UPDATE_HANDOFF_TIMEOUT, next: Date.now() + UPDATE_HOUR_MS })}\n`, { mode: 0o600 });
    try { return cleanWindowsUpdate(); } finally { cleanedAt = Date.now(); }
  });
  // Past the outer deadline, expiry itself would restore the timeout text: the deadline must still
  // have been ahead when cleanup finished.
  if (!r.reached || !(cleanedAt < outerDeadline)) { notReachedOnOs(label); if (r.reached) console.error("    (c8g: the outer deadline passed before cleanup finished)"); return; }
  const a = r.attemptAfter;
  const text = a?.result === handoffLimit.UPDATE_HANDOFF_TIMEOUT ? "timeout" : typeof a?.result === "string" && a.result.startsWith("Windows automatic updater was interrupted") ? "interrupted" : "other";
  console.log(`    c8g outcome=${r.outcome}, result-text=${text}, failures=${String(a?.failures)}, receipt=${r.receiptGone ? "removed" : "kept"}`);
  grade(label, r.outcome === "failed" && r.receiptGone && text === "timeout" && a?.failures === 1);
}

/** The reviewer's limit 2: the daemon restarts while a counted, paused receipt stands (stage A wrote
 *  the count and marked the receipt timeoutCounted). Its first cleanup fails once, as a transient
 *  observation failure would; the next tick recovers. The counted failure must survive both: the
 *  failure path may not persist the restarted daemon's initial in-memory attempt over it, and the
 *  mark keeps recovery from recounting, so a lost count would stay lost. */
async function runCell8hWinRestartKeepsCount(): Promise<void> {
  const label = LABELS.c8hWinRestartKeepsCount;
  if (!isWin) { notReachedOffOs(label); return; }
  if (!existsSync(join(DIST_DAEMON, "auto-update.js"))) { notReachedOnOs(label); return; }
  let ticks: AttemptReading[] | undefined;
  const r = await runWinCleanCase("c8h-win-restart", Date.now() - 60_000, true, async (dir) => {
    const receiptFile = join(dir, "update-windows.json");
    const receipt = JSON.parse(readFileSync(receiptFile, "utf8")) as Record<string, unknown>;
    writeFileSync(receiptFile, `${JSON.stringify({ ...receipt, revoked: true, timeoutCounted: true })}\n`, { mode: 0o600 });
    writeFileSync(join(dir, "update-attempt.json"), `${JSON.stringify({ version: "99.0.0", failures: 1, result: HANDOFF_INTERRUPTED, next: Date.now() + 30 * 60_000 })}\n`, { mode: 0o600 });
    ticks = await driveWindowsDaemon(dir, 2, {}, true);
    return ticks ? "driven" : "not-driven";
  });
  if (!r.reached || r.outcome !== "driven" || !ticks) { notReachedOnOs(label); return; }
  const [first, second] = ticks as [AttemptReading, AttemptReading];
  // The first tick must have hit the injected failure and the second must have run cleanup.
  if (first.injected !== 1 || typeof second.taskChecks !== "number" || second.taskChecks < 1) {
    notReachedOnOs(label); console.error(`    (c8h: injected=${String(first.injected)}, task-checks=${String(second.taskChecks)})`); return;
  }
  console.log(`    c8h tick1 failures=${String(first.failures)}; tick2 failures=${String(second.failures)} interrupted-text=${second.result === HANDOFF_INTERRUPTED ? "yes" : "no"}, receipt=${r.receiptHeld ? "held" : "changed"}, pause=${r.pausedAfterNonce === r.nonce ? "same-nonce" : "none"}`);
  grade(label, first.failures === 1 && second.failures === 1 && second.result === HANDOFF_INTERRUPTED && r.receiptHeld && r.pausedAfterNonce === r.nonce);
}

/** The cold read's finding 3: once a version has failed twice, automatic retries stop, but the status
 *  kept any result starting with the timeout words, so the macOS/Windows hand-off timeout's "retrying
 *  automatically" still showed. Builds the daemon (built auto-update.js) over an attempt capped at two
 *  failures for the latest seen version, last result the hand-off timeout, and reads status() without
 *  any tick: it must show the existing failure-limit sentence and claim no retry. */
async function runCell17CappedTimeoutNoRetryClaim(): Promise<void> {
  const label = LABELS.c17CappedTimeoutNoRetryClaim;
  const autoUpdate = join(DIST_DAEMON, "auto-update.js");
  if (!existsSync(autoUpdate)) { notReachedOnOs(label); return; }
  const dir = join(scratch, "c17-capped-timeout");
  mkPrivate(dir);
  writeFileSync(join(dir, "update-attempt.json"), `${JSON.stringify({ version: "99.0.0", failures: 2, result: handoffLimit.UPDATE_HANDOFF_TIMEOUT, next: Date.now() + 3_600_000 })}\n`, { mode: 0o600 });
  writeFileSync(join(dir, "update-check.json"), `${JSON.stringify({ v: 1, latest: "99.0.0", attemptedAt: Date.now(), checkedAt: Date.now(), firstSeenAt: Date.now() - 7_200_000 })}\n`, { mode: 0o600 });
  const driver = join(dir, "status-driver.mjs");
  writeFileSync(driver, [
    `const { automaticUpdates } = await import(${JSON.stringify(pathToFileURL(autoUpdate).href)});`,
    "const updater = automaticUpdates({ version: '1.0.0', eligible: () => true, prepare: async () => { throw new Error('unexpected update'); }, abort: async () => {}, report: () => {} });",
    "try { const s = updater.status(); console.log(JSON.stringify({ automatic: s.automatic, failures: s.failures, lastResult: s.lastResult, latest: s.latest })); }",
    "finally { await updater.close(); }",
  ].join("\n"), { mode: 0o600 });
  const run = await runNodeDriver([driver], { COTAL_HOME: dir });
  const shown = parseLastJson<{ automatic?: unknown; failures?: unknown; lastResult?: unknown; latest?: unknown }>(run.stdout);
  // Reached only if the status saw the capped attempt with automatic updates on for this platform.
  if (!shown || shown.failures !== 2 || shown.latest !== "99.0.0" || shown.automatic !== true) {
    notReachedOnOs(label); console.error(`    (c17: automatic=${String(shown?.automatic)}, failures=${String(shown?.failures)}, latest=${String(shown?.latest)})`); return;
  }
  const text = typeof shown.lastResult === "string" ? shown.lastResult : "";
  const outcome = text === "version 99.0.0 failed twice; waiting for a newer version or manual update" ? "failure-limit" : text.includes("retrying automatically") ? "claims-retry" : "other";
  console.log(`    c17 last-result=${outcome}`);
  grade(label, outcome === "failure-limit");
}

/** The cold read's finding 5.2: with stage A's bounded next, the daemon's status showed a next attempt
 *  an hour out while the pause kept automatic updates off, though no install follows it. Drives one
 *  tick over an expired, undrained receipt (stage A counts it and pauses) and reads the daemon's own
 *  status(): automatic off and no nextAttempt. */
async function runCell8iWinPausedNoNextAttempt(): Promise<void> {
  const label = LABELS.c8iWinPausedNoNextAttempt;
  if (!isWin) { notReachedOffOs(label); return; }
  if (!existsSync(join(DIST_DAEMON, "auto-update.js"))) { notReachedOnOs(label); return; }
  let ticks: AttemptReading[] | undefined;
  const r = await runWinCleanCase("c8i-win-paused-status", Date.now() - 60_000, false, async (dir) => {
    ticks = await driveWindowsDaemon(dir, 1);
    return ticks ? "driven" : "not-driven";
  });
  if (!r.reached || r.outcome !== "driven" || !ticks) { notReachedOnOs(label); return; }
  const [after] = ticks as [AttemptReading];
  // Reached only if the tick ran cleanup and the attempt is in fact paused and counted.
  if (typeof after.taskChecks !== "number" || after.taskChecks < 1 || r.pausedAfterNonce !== r.nonce || after.failures !== 1 || !after.status) {
    notReachedOnOs(label); console.error(`    (c8i: task-checks=${String(after.taskChecks)}, paused=${r.pausedAfterNonce === r.nonce ? "yes" : "no"}, failures=${String(after.failures)})`); return;
  }
  console.log(`    c8i automatic=${String(after.status.automatic)}, next-attempt=${after.status.nextAttempt === null ? "none" : "shown"}`);
  grade(label, after.status.automatic === false && after.status.nextAttempt === null);
}

/** automaticUpdates' Windows hand-off settlement recognises a cleared interruption by its result and a next of "never". Under
 *  stage A an interrupted attempt carries a bounded next, so the daemon must recognise the clearance
 *  by the interrupted result alone: a person's clearance of the paused receipt, seen on the next tick,
 *  resets the attempt to due with the existing cleared sentence. The attempt record is written in the
 *  stage A shape (interrupted sentence, counted, next half an hour out). */
async function runCell8fWinClearedInterruption(): Promise<void> {
  const label = LABELS.c8fWinClearedInterruption;
  if (!isWin) { notReachedOffOs(label); return; }
  if (!existsSync(join(DIST_DAEMON, "auto-update.js"))) { notReachedOnOs(label); return; }
  let ticks: AttemptReading[] | undefined;
  const r = await runWinCleanCase("c8f-win-cleared", Date.now() - 60_000, true, async (dir) => {
    const receipt = JSON.parse(readFileSync(join(dir, "update-windows.json"), "utf8")) as { nonce: string };
    writeFileSync(join(dir, "update-attempt.json"), `${JSON.stringify({ version: "99.0.0", failures: 1, result: HANDOFF_INTERRUPTED, next: Date.now() + 30 * 60_000 })}\n`, { mode: 0o600 });
    writeFileSync(join(dir, "update-windows-clear.json"), `${JSON.stringify({ v: 1, nonce: receipt.nonce })}\n`, { mode: 0o600 });
    // With the registry check off (COTAL_NO_UPDATE_CHECK, which also turns automatic installation off),
    // the tick ends after it settles the hand-off, so what it wrote is the clearance alone.
    ticks = await driveWindowsDaemon(dir, 1, { COTAL_NO_UPDATE_CHECK: "1" });
    return ticks ? "driven" : "not-driven";
  });
  if (!r.reached || r.outcome !== "driven" || !ticks) { notReachedOnOs(label); return; }
  const [after] = ticks as [AttemptReading];
  if (typeof after.taskChecks !== "number" || after.taskChecks < 1) { notReachedOnOs(label); console.error("    (c8f: the daemon loop was not seen settling the hand-off)"); return; }
  // Three distinct outcomes, never merged:
  //   cleared-and-due: the cleared sentence and next 0, with no registry check and no update prepared;
  //   cleared-then-normal-check: the tick went on into a normal update check (a registry check record
  //     or a prepared update), so whatever it wrote is not the clearance's own record;
  //   not-cleared: the result is still the interrupted sentence, or anything else.
  const normalCheck = after.registryChecked === true || (typeof after.prepares === "number" && after.prepares > 0);
  const outcome = normalCheck ? "cleared-then-normal-check"
    : after.result === "Windows automatic update interruption cleared" && after.next === 0 ? "cleared-and-due" : "not-cleared";
  console.log(`    c8f outcome=${outcome}, result=${after.result === "Windows automatic update interruption cleared" ? "cleared-sentence" : after.result === HANDOFF_INTERRUPTED ? "interrupted-sentence" : "other"}, next=${after.next === 0 ? "due" : "not-due"}, receipt=${r.receiptGone ? "removed" : "kept"}`);
  if (outcome === "cleared-then-normal-check") { notReachedOnOs(label); console.error("    (c8f: the tick entered a normal update check, so the clearance's own record was not observed)"); return; }
  grade(label, outcome === "cleared-and-due" && r.receiptGone);
}


async function runCell8aAnd8bWinClean(): Promise<void> {
  if (!isWin) {
    notReachedOffOs(LABELS.c8aWinCleanControl);
    notReachedOffOs(LABELS.c8bWinCleanExpired);
    return;
  }
  const ctrl = await runWinCleanCase("c8a-win-ctrl", Date.now() + 60_000, false);
  if (!ctrl.reached) notReachedOnOs(LABELS.c8aWinCleanControl);
  else {
    grade(
      LABELS.c8aWinCleanControl,
      ctrl.outcome === "paused" && ctrl.receiptHeld && ctrl.pausedAfterNonce === ctrl.nonce
        && ctrl.pausedAfterBoot === ctrl.bootId && ctrl.attemptSame,
    );
  }

  const expired = await runWinCleanCase("c8b-win-expired", Date.now() - 60_000, true);
  if (!expired.reached || expired.pausedBeforeNonce !== expired.nonce) notReachedOnOs(LABELS.c8bWinCleanExpired);
  else {
    const a = expired.attemptAfter;
    grade(
      LABELS.c8bWinCleanExpired,
      expired.outcome === "paused" && expired.receiptHeld
        && expired.pausedBeforeNonce === expired.nonce
        && expired.pausedAfterNonce === expired.nonce
        && expired.pausedAfterBoot === expired.bootId
        && a?.failures === 1 && a.result === HANDOFF_INTERRUPTED
        && typeof a.next === "number" && a.next <= Date.now() + UPDATE_HOUR_MS,
    );
  }
}

/** Every part of the Windows helper's own budget is an exported, named bound that the helper uses;
 *  their sum, with the startup allowance, must end before Task Scheduler stops the task and before
 *  the receipt expires. Off Windows this is a source and arithmetic check of the same bounds. */
function runCell9InnerBudget(): void {
  const named = handoffLimit as unknown as Record<string, unknown>;
  const update = named.WINDOWS_HELPER_UPDATE_LIMIT_MS, drain = named.WINDOWS_HELPER_DRAIN_MS, startup = named.WINDOWS_HELPER_STARTUP_ALLOWANCE_MS;
  if (![update, drain, startup].every((value) => Number.isSafeInteger(value) && (value as number) > 0)) { fail(LABELS.c9InnerBudget); return; }
  const inner = (update as number) + (drain as number) + (startup as number);
  const taskSec = secondsOfIso(/<ExecutionTimeLimit>([^<]*)<\/ExecutionTimeLimit>/.exec(
    renderAutomaticUpdateTask("S-1-5-21-123", ["C:\\node.exe", "C:\\entry.js", "a".repeat(32), "C:\\private"], "C:\\private").subarray(2).toString("utf16le"))?.[1]);
  const now = 1_000_000;
  // The helper must wait on those bounds, not on a literal of its own.
  const runner = readFileSync(join(import.meta.dirname, "..", "daemon", "update-windows-runner.ts"), "utf8");
  const usesBounds = /windowsHelperEnd\(/.test(runner) && /native\.drain\(WINDOWS_HELPER_DRAIN_MS\)/.test(runner) && !/30 \* 60_000/.test(runner) && !/drain\(20_000\)/.test(runner);
  grade(LABELS.c9InnerBudget, usesBounds && taskSec !== undefined && inner < taskSec * 1000 && now + inner < handoffDeadline(UPDATE_HANDOFF_LIMIT_MS, now));
}

/** Source only, every system. RegisteredTask.Stop ends every instance of the task, and a pin of the
 *  helper's occurrence identifies none of them, so the daemon may not issue it: the task's own
 *  execution limit ends a live helper, and cleanup only observes it, answering pending while the
 *  owner lives. Graded on update-windows.ts: no task-wide Stop anywhere in it, and cleanup's live-owner
 *  check returns pending with no other step. */
function runCell9cNoTaskWideStop(): void {
  const windows = readFileSync(join(import.meta.dirname, "..", "daemon", "update-windows.ts"), "utf8");
  const clean = windows.slice(windows.indexOf("export function cleanWindowsUpdate("), windows.indexOf("const fd = gate(r);", windows.indexOf("export function cleanWindowsUpdate(")));
  const noStop = !/\.Stop\(/.test(windows) && !/"end"/.test(windows);
  const observes = /if \(boot === "same" && ownerAlive\(r\)\) return "pending";/.test(clean);
  console.log(`    c9c task-wide-stop=${noStop ? "absent" : "present"}, live-owner=${observes ? "observed" : "acted-on"}`);
  grade(LABELS.c9cNoTaskWideStop, noStop && observes);
}

/** Source only, no native cell: when the helper's wait reaches its end with no exit from the updater,
 *  it throws an error of its own kind, and its failure handler records that kind as the shared
 *  timeout text, as a too-late admission is. Graded on the helper's source on every system. */
function runCell9bHelperTimeoutText(): void {
  const runner = readFileSync(join(import.meta.dirname, "..", "daemon", "update-windows-runner.ts"), "utf8");
  const thrown = /if \(code === undefined\) throw new (\w+)\(/.exec(runner)?.[1];
  const mapped = thrown !== undefined && new RegExp(`error instanceof ${thrown}(?: \\|\\| error instanceof \\w+)* \\? UPDATE_HANDOFF_TIMEOUT|error instanceof \\w+ \\|\\| error instanceof ${thrown} \\? UPDATE_HANDOFF_TIMEOUT`).test(runner);
  grade(LABELS.c9bHelperTimeoutText, mapped && !/\?\? "a timeout"/.test(runner));
}

/** The helper's wait is what its receipt's deadline leaves after the drain and a margin, from the
 *  moment of admission; when that cannot cover them it launches nothing. Graded on the exported
 *  budget the helper itself calls, on every system, at an on-time, a late and a too-late admission. */
function runCell10LateAdmission(): void {
  const budget = (handoffLimit as unknown as Record<string, unknown>).windowsHelperBudget as ((deadline: number, now: number) => number | undefined) | undefined;
  const runner = readFileSync(join(import.meta.dirname, "..", "daemon", "update-windows-runner.ts"), "utf8");
  if (typeof budget !== "function" || !/windowsHelperEnd\(/.test(runner)) { fail(LABELS.c10LateAdmission); return; }
  const start = 1_000_000, deadline = handoffDeadline(UPDATE_HANDOFF_LIMIT_MS, start);
  const onTime = budget(deadline, start), late = budget(deadline, start + 20 * 60_000), tooLate = budget(deadline, deadline - 10_000), expired = budget(deadline, deadline + 1);
  grade(LABELS.c10LateAdmission, onTime !== undefined && late !== undefined && onTime > late
    && start + onTime < deadline && start + 20 * 60_000 + late < deadline
    && onTime - late === 20 * 60_000 && tooLate === undefined && expired === undefined);
}

/** A too-late admission is recorded as the existing timed-out reason, and a new attempt writes a new
 *  receipt whose deadline is set when it is started, so its helper gets the full budget again and a
 *  late admission cannot repeat on the same clock. Graded on the helper's source and the shared
 *  budget, on every system; the native task is not started here. */
function runCell10bNextAttempt(): void {
  const named = handoffLimit as unknown as Record<string, unknown>;
  const budget = named.windowsHelperBudget as ((deadline: number, now: number) => number | undefined) | undefined;
  const runner = readFileSync(join(import.meta.dirname, "..", "daemon", "update-windows-runner.ts"), "utf8");
  const windows = readFileSync(join(import.meta.dirname, "..", "daemon", "update-windows.ts"), "utf8");
  if (typeof budget !== "function") { fail(LABELS.c10bNextAttempt); return; }
  // The late admission names the shared timed-out reason, not a sentence of its own.
  const recordsTimeout = /LateAdmission \? UPDATE_HANDOFF_TIMEOUT/.test(runner) && !/started too late/.test(runner);
  // Each start writes its receipt's deadline from that start's own clock.
  const freshDeadline = /deadline: handoffDeadline\(limitMs\)/.test(windows.slice(windows.indexOf("export function startWindowsUpdate(")));
  const first = 1_000_000, late = handoffDeadline(UPDATE_HANDOFF_LIMIT_MS, first) - 10_000, retry = late + UPDATE_HOUR_MS;
  const full = budget(handoffDeadline(UPDATE_HANDOFF_LIMIT_MS, retry), retry);
  grade(LABELS.c10bNextAttempt, recordsTimeout && freshDeadline && budget(handoffDeadline(UPDATE_HANDOFF_LIMIT_MS, first), late) === undefined
    && full !== undefined && full === budget(handoffDeadline(UPDATE_HANDOFF_LIMIT_MS, first), first));
}

/** One monotonic end is taken when the budget is computed; just before the launch the time left to
 *  it is checked again, and the wait after launch runs to that same end. A capture step that uses
 *  the remaining time leaves nothing, so no updater is launched. Graded on the exported end and
 *  remaining-time functions and the helper's source order, on every system; no native helper runs. */
function runCell10cCaptureConsumes(): void {
  const named = handoffLimit as unknown as Record<string, unknown>;
  const endOf = named.windowsHelperEnd as ((deadline: number | undefined, wallNow: number, monoNow: number) => number | undefined) | undefined;
  const leftAt = named.windowsHelperLeft as ((end: number, monoNow: number) => number | undefined) | undefined;
  const budget = named.windowsHelperBudget as ((deadline: number, now: number) => number | undefined) | undefined;
  if (typeof endOf !== "function" || typeof leftAt !== "function" || typeof budget !== "function") { fail(LABELS.c10cCaptureConsumes); return; }
  const runner = readFileSync(join(import.meta.dirname, "..", "daemon", "update-windows-runner.ts"), "utf8");
  const at = (text: string) => runner.indexOf(text);
  const capture = at("await captureWindowsAutomaticActivation("), launch = at("native.launch(");
  const ordered = at("windowsHelperEnd(") > 0 && at("windowsHelperEnd(") < capture && at("windowsHelperLeft(") > capture && at("windowsHelperLeft(") < launch;
  const sameEnd = /performance\.now\(\) < end\b/.test(runner) && !/performance\.now\(\) \+ budget/.test(runner);
  const wall = 1_000_000, deadline = handoffDeadline(UPDATE_HANDOFF_LIMIT_MS, wall), full = budget(deadline, wall)!;
  const end = endOf(deadline, wall, 0);
  grade(LABELS.c10cCaptureConsumes, ordered && sameEnd && end === full && leftAt(end!, 0) === full
    && leftAt(end!, full / 2) === full / 2 && leftAt(end!, full) === undefined && leftAt(end!, full + 1) === undefined
    && endOf(deadline, deadline + 1, 0) === undefined);
}

/** A synthetic failed receipt whose runner pid is gone, with a recorded process group that is empty
 *  (control) or that still holds a live member. Only the recorded group is probed, with signal 0. */
async function runCell11MacGroup(): Promise<void> {
  if (!isMac) { notReachedOffOs(LABELS.c11MacGroupControl); notReachedOffOs(LABELS.c11MacGroupLive); return; }
  if (!existsSync(LAUNCHD_DIST_JS)) { notReachedOnOs(LABELS.c11MacGroupControl); notReachedOnOs(LABELS.c11MacGroupLive); return; }
  const runCase = async (tag: string, liveMember: boolean) => {
    const dir = join(scratch, tag), cotal = join(dir, "cotal");
    mkPrivate(dir, cotal);
    const leaderStarted = join(dir, "leader.started"), memberStarted = join(dir, "member.started");
    const memberStop = registerStopFile(join(dir, "member.stop"));
    // A detached leader makes its own group; with a member it starts one in that group and exits.
    const leaderScript = join(dir, "leader.cjs");
    writeFileSync(leaderScript, [
      'const { spawn } = require("node:child_process");',
      'const fs = require("node:fs");',
      `fs.writeFileSync(${JSON.stringify(leaderStarted)}, String(process.pid));`,
      // The member must outlive its leader, as an updater's descendant would: it ends only on its stop
      // file or its bound, never on losing its parent (the shared sleeper exits on that).
      liveMember ? `const m = spawn(process.execPath, ["-e", ${JSON.stringify([
        'const fs = require("node:fs");',
        `fs.writeFileSync(${JSON.stringify(memberStarted)}, String(process.pid));`,
        `setInterval(() => { if (fs.existsSync(${JSON.stringify(memberStop)})) process.exit(0); }, 25);`,
        'setTimeout(() => process.exit(0), 8000);',
      ].join(" "))}], { stdio: "ignore", detached: false }); m.unref();` : "",
      'setTimeout(() => process.exit(0), 200);',
    ].join("\n"), { mode: 0o600 });
    const leader = trackOwned(spawn(process.execPath, [leaderScript], { stdio: "ignore", detached: true, env: baseChildEnv() }));
    const leaderPid = leader.pid;
    const leaderStart = leaderPid !== undefined ? safeBirth(leaderPid) : undefined;
    await new Promise<void>((resolve) => { leader.once("close", () => resolve()); leader.once("error", () => resolve()); });
    const memberWait = Date.now() + 2000;
    while (liveMember && Date.now() < memberWait && !existsSync(memberStarted)) await delay(25);
    if (leaderPid === undefined || leaderStart === undefined || (liveMember && !existsSync(memberStarted))) return { reached: false, threw: false, err: "", receiptKept: false };
    try {
      const label = `ai.cotal.update.${randomBytes(16).toString("hex")}`;
      const argv = [process.execPath, RUNNER_DIST_JS, label, join(dir, "cotal.js")];
      const plistPath = join(cotal, `${label}.plist`);
      const plistText = renderUpdateLaunchAgent(label, argv, { PATH: "/bin", HOME: dir });
      writeFileSync(plistPath, plistText, { mode: 0o600 });
      const sha256 = createHash("sha256").update(plistText).digest("hex");
      const receiptFile = join(cotal, "update-launchd.json");
      writeFileSync(join(cotal, "update-attempt.json"), `${JSON.stringify({ version: "99.0.0", failures: 0, result: "updating", next: Date.now() + 3_600_000 })}\n`, { mode: 0o600 });
      writeFileSync(receiptFile, `${JSON.stringify({ label, source: plistPath, sha256, argv, failures: 0, limitMs: 1000, deadline: Date.now() + 60_000 })}\n`, { mode: 0o600 });
      writeFileSync(join(cotal, "update-launchd-result.json"), `${JSON.stringify({ pid: leaderPid, start: leaderStart, pgid: leaderPid, done: false })}\n`, { mode: 0o600 });
      const driver = join(dir, "clean-driver.mjs");
      writeFileSync(driver, [
        `import { cleanLaunchUpdate } from ${JSON.stringify(pathToFileURL(LAUNCHD_DIST_JS).href)};`,
        'let threw = false, value = "", err = "";',
        'try { value = cleanLaunchUpdate(); } catch (e) { threw = true; err = e instanceof Error ? e.message : String(e); }',
        'console.log(JSON.stringify({ threw, value, err }));',
      ].join("\n"), { mode: 0o600 });
      // The live member must still be in the group when cleanup reads it, and still after.
      const memberPid = liveMember ? Number(readFileSync(memberStarted, "utf8").trim()) : 0;
      const memberAlive = () => { try { process.kill(memberPid, 0); return true; } catch { return false; } };
      // The recorded group itself, probed with signal 0 only, right around cleanup.
      const groupNonEmpty = () => { try { process.kill(-leaderPid, 0); return true; } catch { return false; } };
      const aliveBefore = !liveMember || (memberAlive() && groupNonEmpty());
      const run = await runNodeDriver([driver], { COTAL_HOME: cotal });
      const aliveAfter = !liveMember || (groupNonEmpty() && memberAlive());
      const parsed = parseLastJson<{ threw: boolean; value: string; err: string }>(run.stdout);
      const unavailable = parsed !== undefined && /cannot inspect updater job|launchd job list/.test(parsed.err);
      return { reached: parsed !== undefined && !unavailable && aliveBefore && aliveAfter, threw: parsed?.threw ?? false, value: parsed?.value ?? "", err: parsed?.err ?? "", receiptKept: existsSync(receiptFile) };
    } finally { triggerStopFile(memberStop); }
  };
  const ctrl = await runCase("c11-group-empty", false);
  if (!ctrl.reached) notReachedOnOs(LABELS.c11MacGroupControl);
  else grade(LABELS.c11MacGroupControl, !ctrl.threw && (ctrl as { value?: string }).value === "failed" && !ctrl.receiptKept);
  const live = await runCase("c11-group-live", true);
  if (!live.reached) notReachedOnOs(LABELS.c11MacGroupLive);
  else grade(LABELS.c11MacGroupLive, live.receiptKept && (live.threw ? live.err === "updater runner is still present after native removal" : (live as { value?: string }).value === "pending"));
}

/** A hook for a cleanup driver: the first time cleanup asks launchd about its job, which is after it
 *  read the runner's result, the hook writes that result, as a runner admitted in between would. */
const writeLateResultHook = (): string => {
  const hookPath = join(scratch, "late-result-hook.mjs");
  writeFileSync(hookPath, [
    'import fs from "node:fs";',
    'import Module from "node:module";',
    'const target = process.env.COTAL_TEST_HOOK_TARGET;',
    'const active = !target || process.argv[1] === target;',
    'const late = active ? process.env.COTAL_TEST_LATE_RESULT : undefined;',
    'const countFile = active ? process.env.COTAL_TEST_FAULT_COUNT_FILE : undefined;',
    'let hits = 0;',
    'if (countFile) fs.writeFileSync(countFile, "0");',
    'if (late) {',
    '  const { path, text } = JSON.parse(late);',
    '  const origLoad = Module._load;',
    '  Module._load = function patchedLoad(request, parent, isMain) {',
    '    const exp = origLoad.call(this, request, parent, isMain);',
    '    if (typeof request === "string" && request.endsWith("peercred.node") && exp && typeof exp.launchdJob === "function") {',
    '      const orig = exp.launchdJob;',
    '      return new Proxy(exp, { get(t, prop, recv) {',
    '        if (prop !== "launchdJob") return Reflect.get(t, prop, recv);',
    '        return (label) => { const found = orig(label); if (hits === 0) { hits++; fs.writeFileSync(path, text, { mode: 0o600 }); if (countFile) fs.writeFileSync(countFile, String(hits)); } return found; };',
    '      } });',
    '    }',
    '    return exp;',
    '  };',
    '}',
  ].join("\n"), { mode: 0o600 });
  return hookPath;
};

/** The process group a pid belongs to, read with ps; undefined when it cannot be read. */
const groupOf = (pid: number): number | undefined => {
  try { const n = Number(execFileSync("/bin/ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8", timeout: 5000 }).trim()); return Number.isSafeInteger(n) && n > 1 ? n : undefined; }
  catch { return undefined; }
};

/** A cleanup driver's outcome as a fixed label: its return value, or which known refusal it threw. */
const cleanupOutcome = (parsed: { threw: boolean; value: string; err: string }): string =>
  !parsed.threw ? `returned-${/^(pending|failed|completed|absent)$/.test(parsed.value) ? parsed.value : "other"}`
    : parsed.err === "updater runner is still present after native removal" ? "threw-still-present" : "threw-other";

/** One synthetic macOS cleanup: a receipt and attempt under a private home, an optional result file,
 *  and a driver that calls cleanLaunchUpdate, optionally under the late-result hook. */
async function runMacCleanup(dir: string, opts: { deadline: number; result?: object; lateResult?: object; hook?: string }) {
  const cotal = join(dir, "cotal");
  mkPrivate(dir, cotal);
  const label = `ai.cotal.update.${randomBytes(16).toString("hex")}`;
  const argv = [process.execPath, RUNNER_DIST_JS, label, join(dir, "cotal.js")];
  const plistPath = join(cotal, `${label}.plist`);
  const plistText = renderUpdateLaunchAgent(label, argv, { PATH: "/bin", HOME: dir });
  writeFileSync(plistPath, plistText, { mode: 0o600 });
  const sha256 = createHash("sha256").update(plistText).digest("hex");
  const receiptFile = join(cotal, "update-launchd.json"), resultFile = join(cotal, "update-launchd-result.json"), attemptFile = join(cotal, "update-attempt.json");
  writeFileSync(attemptFile, `${JSON.stringify({ version: "99.0.0", failures: 0, result: "updating", next: Date.now() + 3_600_000 })}\n`, { mode: 0o600 });
  writeFileSync(receiptFile, `${JSON.stringify({ label, source: plistPath, sha256, argv, failures: 0, limitMs: 1000, deadline: opts.deadline })}\n`, { mode: 0o600 });
  if (opts.result) writeFileSync(resultFile, `${JSON.stringify(opts.result)}\n`, { mode: 0o600 });
  const driver = join(dir, "clean-driver.mjs"), countFile = join(dir, "hook-count.txt");
  writeFileSync(driver, [
    `import { cleanLaunchUpdate } from ${JSON.stringify(pathToFileURL(LAUNCHD_DIST_JS).href)};`,
    'let threw = false, value = "", err = "";',
    'try { value = cleanLaunchUpdate(); } catch (e) { threw = true; err = e instanceof Error ? e.message : String(e); }',
    'console.log(JSON.stringify({ threw, value, err }));',
  ].join("\n"), { mode: 0o600 });
  const env: Record<string, string> = { COTAL_HOME: cotal };
  if (opts.hook && opts.lateResult) Object.assign(env, { COTAL_TEST_HOOK_TARGET: driver, COTAL_TEST_FAULT_COUNT_FILE: countFile, COTAL_TEST_LATE_RESULT: JSON.stringify({ path: resultFile, text: `${JSON.stringify(opts.lateResult)}\n` }) });
  const run = await runNodeDriver(opts.hook ? ["--import", pathToFileURL(opts.hook).href, driver] : [driver], env);
  const parsed = parseLastJson<{ threw: boolean; value: string; err: string }>(run.stdout);
  let attempt: { failures?: unknown; result?: unknown } | undefined;
  try { attempt = JSON.parse(readFileSync(attemptFile, "utf8")); } catch { attempt = undefined; }
  return {
    parsed, unavailable: parsed !== undefined && /cannot inspect updater job|launchd job list/.test(parsed.err),
    receiptKept: existsSync(receiptFile), resultKept: existsSync(resultFile), attempt, hookHits: readFaultCount(countFile),
  };
}

/** Point 3, synthetic: the recorded runner start token does not match the live leader of the recorded
 *  group. No reuse is observed; the cell writes the mismatch itself. The sleeper is detached, so it
 *  leads its own group, and the result records its pid as runner and group with a start token it
 *  never had (its own with a digit appended). A pid is not given out while a group of that id
 *  exists, so a leader that is not the recorded runner means the recorded runner's group has ended;
 *  cleanup must retire the receipt as one counted failure rather than throw on every tick. */
async function runCell12MacGroupReused(): Promise<void> {
  const label = LABELS.c12MacGroupReused;
  if (!isMac) { notReachedOffOs(label); return; }
  if (!existsSync(LAUNCHD_DIST_JS)) { notReachedOnOs(label); return; }
  const dir = join(scratch, "c12-group-reused");
  mkPrivate(dir);
  const started = join(dir, "sleeper.started"), stop = registerStopFile(join(dir, "sleeper.stop"));
  const sleeper = trackOwned(spawn(process.execPath, ["-e", boundedSleeperCode(started, stop, 15_000)], { stdio: "ignore", detached: true, env: baseChildEnv() }));
  try {
    const pid = sleeper.pid, start = pid !== undefined ? safeBirth(pid) : undefined;
    const wait = Date.now() + 2000;
    while (Date.now() < wait && !existsSync(started)) await delay(25);
    if (pid === undefined || start === undefined || !existsSync(started) || groupOf(pid) !== pid) { notReachedOnOs(label); return; }
    const r = await runMacCleanup(dir, { deadline: Date.now() + 60_000, result: { pid, start: `${start}0`, pgid: pid, done: false } });
    const stillSame = safeBirth(pid) === start && groupOf(pid) === pid;
    if (!r.parsed || r.unavailable || !stillSame) { notReachedOnOs(label); return; }
    console.log(`    c12 outcome=${cleanupOutcome(r.parsed)}, receipt=${r.receiptKept ? "kept" : "removed"}, failures=${String(r.attempt?.failures)}`);
    grade(label, !r.parsed.threw && r.parsed.value === "failed" && !r.receiptKept && r.attempt?.failures === 1);
  } finally { triggerStopFile(stop); }
}

/** Point 3, single read: cleanup reads the runner's result before it asks launchd about the job. A
 *  runner admitted in between, live in its own group, must keep the receipt: cleanup may not retire
 *  it on a result it read as absent. The hook writes the result right after cleanup's first launchd
 *  question; the deadline is past, as in the cold read's case. */
async function runCell13MacLateResult(hook: string): Promise<void> {
  const label = LABELS.c13MacLateResult;
  if (!isMac) { notReachedOffOs(label); return; }
  if (!existsSync(LAUNCHD_DIST_JS)) { notReachedOnOs(label); return; }
  const dir = join(scratch, "c13-late-result");
  mkPrivate(dir);
  const started = join(dir, "sleeper.started"), stop = registerStopFile(join(dir, "sleeper.stop"));
  const sleeper = trackOwned(spawn(process.execPath, ["-e", boundedSleeperCode(started, stop, 15_000)], { stdio: "ignore", detached: true, env: baseChildEnv() }));
  try {
    const pid = sleeper.pid, start = pid !== undefined ? safeBirth(pid) : undefined;
    const wait = Date.now() + 2000;
    while (Date.now() < wait && !existsSync(started)) await delay(25);
    if (pid === undefined || start === undefined || !existsSync(started) || groupOf(pid) !== pid) { notReachedOnOs(label); return; }
    const r = await runMacCleanup(dir, { deadline: Date.now() - 60_000, hook, lateResult: { pid, start, pgid: pid, done: false } });
    const alive = safeBirth(pid) === start && groupOf(pid) === pid;
    if (!r.parsed || r.unavailable || r.hookHits !== 1 || !alive) { notReachedOnOs(label); return; }
    console.log(`    c13 outcome=${cleanupOutcome(r.parsed)}, receipt=${r.receiptKept ? "kept" : "removed"}, result=${r.resultKept ? "kept" : "removed"}`);
    grade(label, r.receiptKept && r.resultKept && (r.parsed.threw ? r.parsed.err === "updater runner is still present after native removal" : r.parsed.value === "pending"));
  } finally { triggerStopFile(stop); }
}

/** Set once c14a has seen the runner's spawn counter count a real launch; c16 relies on it. */
let spawnCounterSeen = false;

/** Point 4: a runner that launchd starts after its receipt's deadline has no time left, as the
 *  Windows helper's too-late admission has none. It must launch no updater and record the shared
 *  timeout text as one counted failure. */
async function runCell14MacLateRunner(hookPath: string): Promise<void> {
  const label = LABELS.c14MacLateRunner;
  if (!isMac) { notReachedOffOs(LABELS.c14aSpawnCounterControl); notReachedOffOs(label); return; }
  if (!existsSync(RUNNER_DIST_JS)) { notReachedOnOs(LABELS.c14aSpawnCounterControl); notReachedOnOs(label); return; }
  // The counter must first be seen counting: an on-time runner launches its updater, so its count is
  // at least one. Without that, a zero below could be a counter that does not count.
  const ctrl = await runLaunchdRunnerCase(hookPath, "c14a-spawn-control", "inactive", false);
  const controlled = ctrl.exited && ctrl.exitCode !== undefined && ctrl.faultHits === 0 && ctrl.resultPresent && ctrl.spawns >= 0;
  if (!controlled) notReachedOnOs(LABELS.c14aSpawnCounterControl);
  else {
    console.log(`    c14a spawns=${ctrl.spawns}, updater-marker=${ctrl.updaterRan ? "yes" : "no"}, exit=${ctrl.exitCode}`);
    grade(LABELS.c14aSpawnCounterControl, ctrl.spawns >= 1 && ctrl.updaterRan && ctrl.exitCode === 0);
  }
  if (!controlled || ctrl.spawns < 1 || !ctrl.updaterRan) { notReachedOnOs(label); console.error("    (c14: the spawn counter was not seen counting a real launch)"); return; }
  spawnCounterSeen = true;
  const r = await runLaunchdRunnerCase(hookPath, "c14-late-runner", "inactive", false, Date.now() - 1000);
  // The spawn count is the evidence that no updater was launched; the updater's own marker only adds to it.
  if (!r.exited || r.exitCode === undefined || r.faultHits !== 0 || !r.resultPresent || r.spawns < 0) { notReachedOnOs(label); return; }
  console.log(`    c14 spawns=${r.spawns}, updater-marker=${r.updaterRan ? "yes" : "no"}, exit=${r.exitCode}, result-done=${String(r.done)}, failures=${String(r.attempt?.failures)}, timeout-text=${r.attempt?.result === handoffLimit.UPDATE_HANDOFF_TIMEOUT ? "yes" : "no"}`);
  grade(label, r.spawns === 0 && !r.updaterRan && r.exitCode === 1 && r.done === true
    && r.attempt?.failures === 1 && r.attempt.result === handoffLimit.UPDATE_HANDOFF_TIMEOUT);
}

/** A runner whose recorded start token is real but which has exited: a detached bounded child that
 *  leads its own group, waited until it exits; its group is then empty. */
async function deadRunner(dir: string): Promise<{ pid: number; start: string } | undefined> {
  const started = join(dir, "dead.started");
  const child = trackOwned(spawn(process.execPath, ["-e", `require("node:fs").writeFileSync(${JSON.stringify(started)}, "1"); setTimeout(() => process.exit(0), 400);`], { stdio: "ignore", detached: true, env: baseChildEnv() }));
  // The exit is listened for and the start token read at spawn, so a fast exit cannot be missed.
  const closed = new Promise<void>((resolve) => { child.once("close", () => resolve()); child.once("error", () => resolve()); });
  const pid = child.pid, start = pid !== undefined ? safeBirth(pid) : undefined;
  await closed;
  return pid !== undefined && start !== undefined && existsSync(started) ? { pid, start } : undefined;
}

/** The reviewer's limit on d7747f5332: cleanup compares only pid and start between its two result
 *  reads, and decides on the first read's done and group. Two same-runner changes, each written by the
 *  hook right after cleanup's first launchd question, both with the runner already exited:
 *  (done) the first read says done:false, the second done:true, so the runner finished; cleanup must
 *  not record that attempt as a failure. (group) the first read records a live group, the second
 *  records none; cleanup must keep the receipt rather than retire it while that group is live. The
 *  group is synthetic: an independent detached sleeper's own group, written into the result, not
 *  one the runner created. */
async function runCell15MacSameRunnerChanged(hook: string): Promise<void> {
  const label = LABELS.c15MacSameRunnerChanged;
  if (!isMac) { notReachedOffOs(label); return; }
  if (!existsSync(LAUNCHD_DIST_JS)) { notReachedOnOs(label); return; }
  const doneDir = join(scratch, "c15-done"), groupDir = join(scratch, "c15-group");
  mkPrivate(doneDir, groupDir);
  const runnerA = await deadRunner(doneDir), runnerB = await deadRunner(groupDir);
  const started = join(groupDir, "member.started"), stop = registerStopFile(join(groupDir, "member.stop"));
  const member = trackOwned(spawn(process.execPath, ["-e", boundedSleeperCode(started, stop, 15_000)], { stdio: "ignore", detached: true, env: baseChildEnv() }));
  try {
    const wait = Date.now() + 2000;
    while (Date.now() < wait && !existsSync(started)) await delay(25);
    const live = member.pid;
    if (!runnerA || !runnerB || live === undefined || !existsSync(started) || groupOf(live) !== live) { notReachedOnOs(label); return; }
    const done = await runMacCleanup(doneDir, { deadline: Date.now() + 60_000, hook,
      result: { ...runnerA, pgid: runnerA.pid, done: false }, lateResult: { ...runnerA, pgid: runnerA.pid, done: true } });
    const group = await runMacCleanup(groupDir, { deadline: Date.now() + 60_000, hook,
      result: { ...runnerB, pgid: live, done: false }, lateResult: { ...runnerB, done: false } });
    const liveAfter = groupOf(live) === live;
    if (!done.parsed || done.unavailable || done.hookHits !== 1 || !group.parsed || group.unavailable || group.hookHits !== 1 || !liveAfter) { notReachedOnOs(label); return; }
    console.log(`    c15 done-case outcome=${cleanupOutcome(done.parsed)}, receipt=${done.receiptKept ? "kept" : "removed"}, failures=${String(done.attempt?.failures)}; synthetic-group-case outcome=${cleanupOutcome(group.parsed)}, receipt=${group.receiptKept ? "kept" : "removed"}`);
    // Only two outcomes count: a positively completed settlement (returned completed, receipt and
    // result removed, nothing counted) or the intended hold (still-present or pending, receipt and
    // result kept, nothing counted). absent, failed and any other error are not passes.
    const completed = !done.parsed.threw && done.parsed.value === "completed" && !done.receiptKept && !done.resultKept && done.attempt?.failures === 0;
    const held = (done.parsed.threw ? done.parsed.err === "updater runner is still present after native removal" : done.parsed.value === "pending")
      && done.receiptKept && done.resultKept && done.attempt?.failures === 0;
    const doneOk = completed || held;
    const groupOk = group.receiptKept && (group.parsed.threw ? group.parsed.err === "updater runner is still present after native removal" : group.parsed.value === "pending");
    grade(label, doneOk && groupOk);
  } finally { triggerStopFile(stop); }
}

/** The reviewer's limit on dec7b8e7cc: the runner computes the time its deadline leaves when it loads,
 *  before it reads its settings and opens its log. The hook holds the settings read for 8 s; the
 *  deadline leaves time at admission (proved by when the held read began) but none once the hold
 *  ends. The runner must then launch nothing and record the timeout once. Relies on c14a having seen
 *  the spawn counter count, so a zero means no launch. */
async function runCell16MacLimitAtSpawn(hookPath: string): Promise<void> {
  const label = LABELS.c16MacLimitAtSpawn;
  if (!isMac) { notReachedOffOs(label); return; }
  if (!existsSync(RUNNER_DIST_JS) || !spawnCounterSeen) { notReachedOnOs(label); return; }
  const holdMs = 8000, graceMs = 5000;
  const at = join(scratch, "c16-settings-at.txt");
  const receiptDeadline = Date.now() + graceMs + 4000;
  const r = await runLaunchdRunnerCase(hookPath, "c16-limit-at-spawn", "inactive", false, receiptDeadline,
    { COTAL_TEST_SETTINGS_DELAY_MS: String(holdMs), COTAL_TEST_SETTINGS_AT_FILE: at }, 20_000);
  const [heldText, admission] = existsSync(at) ? readFileSync(at, "utf8").trim().split(" ") : [];
  const heldAt = admission === "admitted" ? Number(heldText) : NaN;
  // Reached only if time was left when the held read began and none was left when it ended.
  const leftAtHold = receiptDeadline - heldAt - graceMs;
  if (!r.exited || r.exitCode === undefined || r.faultHits !== 0 || !r.resultPresent || r.spawns < 0 || !Number.isFinite(heldAt) || leftAtHold <= 0 || leftAtHold >= holdMs) {
    notReachedOnOs(label); console.error(`    (c16: left-at-hold=${Number.isFinite(leftAtHold) ? Math.round(leftAtHold) : "unread"} ms)`); return;
  }
  console.log(`    c16 left-at-hold=${Math.round(leftAtHold)}ms, spawns=${r.spawns}, updater-marker=${r.updaterRan ? "yes" : "no"}, exit=${r.exitCode}, failures=${String(r.attempt?.failures)}, timeout-text=${r.attempt?.result === handoffLimit.UPDATE_HANDOFF_TIMEOUT ? "yes" : "no"}`);
  grade(label, r.spawns === 0 && !r.updaterRan && r.exitCode === 1 && r.done === true
    && r.attempt?.failures === 1 && r.attempt.result === handoffLimit.UPDATE_HANDOFF_TIMEOUT);
}

/** A hook for the daemon driver: the first call to the seat binding's launchdJob reports the job as
 *  unreadable, as a transient launchd observation failure would, so cleanLaunchUpdate throws its
 *  existing "cannot inspect updater job"; every call is counted in a file, and later calls go to the
 *  real binding. Lives in the suite's scratch only. */
const writeTransientLaunchdHook = (): string => {
  const hookPath = join(scratch, "transient-launchd-hook.mjs");
  writeFileSync(hookPath, [
    'import fs from "node:fs";',
    'import Module from "node:module";',
    'const countFile = process.env.COTAL_TEST_LAUNCHD_COUNT_FILE;',
    'let calls = 0, injected = 0;',
    'const record = () => { if (countFile) fs.writeFileSync(countFile, JSON.stringify({ calls, injected })); };',
    'record();',
    'const origLoad = Module._load;',
    'Module._load = function patchedLoad(request, parent, isMain) {',
    '  const exp = origLoad.call(this, request, parent, isMain);',
    '  if (typeof request === "string" && request.endsWith("peercred.node") && exp && typeof exp.launchdJob === "function") {',
    '    const orig = exp.launchdJob;',
    '    return new Proxy(exp, { get(t, prop, recv) {',
    '      if (prop !== "launchdJob") return Reflect.get(t, prop, recv);',
    '      return (label) => { calls++; if (injected === 0) { injected++; record(); return { unavailable: "injected transient observation failure" }; } record(); return orig(label); };',
    '    } });',
    '  }',
    '  return exp;',
    '};',
  ].join("\n"), { mode: 0o600 });
  return hookPath;
};

/** The macOS twin of c8h, a landing defect by the reviewer's rule if reproduced. A runner that timed
 *  out counted its own failure and wrote its result done; the daemon then restarts, so its in-memory
 *  attempt is the initial one (failures 0), and its first cleanup throws once on a transient launchd
 *  observation failure. The daemon's failure path must not persist that initial attempt over the
 *  runner's count, and the next tick, which settles the completed result, must keep it. Drives the
 *  built auto-update.js (mocked interval) for two ticks under the transient-launchd hook; the job is
 *  not loaded, and the runner is a real exited process whose group is empty. */
async function runCell18MacRestartKeepsCount(hook: string): Promise<void> {
  const label = LABELS.c18MacRestartKeepsCount;
  if (!isMac) { notReachedOffOs(label); return; }
  const autoUpdate = join(DIST_DAEMON, "auto-update.js");
  if (!existsSync(LAUNCHD_DIST_JS) || !existsSync(autoUpdate)) { notReachedOnOs(label); return; }
  const dir = join(scratch, "c18-mac-restart"), cotal = join(dir, "cotal");
  mkPrivate(dir, cotal);
  const runner = await deadRunner(dir);
  if (!runner) { notReachedOnOs(label); return; }
  const jobLabel = `ai.cotal.update.${randomBytes(16).toString("hex")}`;
  const argv = [process.execPath, RUNNER_DIST_JS, jobLabel, join(dir, "cotal.js")];
  const plistPath = join(cotal, `${jobLabel}.plist`);
  const plistText = renderUpdateLaunchAgent(jobLabel, argv, { PATH: "/bin", HOME: dir });
  writeFileSync(plistPath, plistText, { mode: 0o600 });
  const sha256 = createHash("sha256").update(plistText).digest("hex");
  const receiptFile = join(cotal, "update-launchd.json"), attemptFile = join(cotal, "update-attempt.json");
  // What the runner left: its own counted timeout, and its result done.
  writeFileSync(attemptFile, `${JSON.stringify({ version: "99.0.0", failures: 1, result: handoffLimit.UPDATE_HANDOFF_TIMEOUT, next: Date.now() + UPDATE_HOUR_MS })}\n`, { mode: 0o600 });
  writeFileSync(receiptFile, `${JSON.stringify({ label: jobLabel, source: plistPath, sha256, argv, failures: 0, limitMs: 1000, deadline: Date.now() - 60_000 })}\n`, { mode: 0o600 });
  writeFileSync(join(cotal, "update-launchd-result.json"), `${JSON.stringify({ ...runner, pgid: runner.pid, done: true })}\n`, { mode: 0o600 });
  const countFile = join(dir, "launchd-count.json"), driver = join(dir, "daemon-driver.mjs");
  writeFileSync(driver, [
    "import { readFileSync } from 'node:fs';",
    "import { join } from 'node:path';",
    "import { mock } from 'node:test';",
    "import { setTimeout as delay } from 'node:timers/promises';",
    `const { automaticUpdates } = await import(${JSON.stringify(pathToFileURL(autoUpdate).href)});`,
    `const count = () => { try { return JSON.parse(readFileSync(${JSON.stringify(countFile)}, 'utf8')); } catch { return { calls: -1, injected: -1 }; } };`,
    "const read = () => ({ ...JSON.parse(readFileSync(join(process.env.COTAL_HOME, 'update-attempt.json'), 'utf8')), ...count() });",
    "mock.timers.enable({ apis: ['setInterval'] });",
    "const updater = automaticUpdates({ version: '1.0.0', eligible: () => true, prepare: async () => { throw new Error('unexpected update'); }, abort: async () => {}, report: () => {} });",
    "const ticks = [];",
    "try {",
    // A tick is done when its launchd calls have risen and then held still for a second.
    "  for (let i = 0; i < 2; i++) { const before = count().calls; mock.timers.tick(30_000); const end = Date.now() + 60_000; let last = -1, still = 0;",
    "    while (Date.now() < end && still < 20) { await delay(50); const now = count().calls; if (now > before && now === last) still++; else { still = 0; last = now; } }",
    "    ticks.push(read()); }",
    "} finally { await updater.close(); mock.timers.reset(); }",
    "console.log(JSON.stringify({ ticks }));",
  ].join("\n"), { mode: 0o600 });
  const run = await runNodeDriver(["--import", pathToFileURL(hook).href, driver], { COTAL_HOME: cotal, COTAL_TEST_LAUNCHD_COUNT_FILE: countFile }, 150_000);
  const ticks = parseLastJson<{ ticks: { failures?: unknown; result?: unknown; calls?: unknown; injected?: unknown }[] }>(run.stdout)?.ticks;
  if (!ticks || ticks.length !== 2) { notReachedOnOs(label); return; }
  const [first, second] = ticks as [typeof ticks[number], typeof ticks[number]];
  // Reached only if tick 1 hit the injected failure once and tick 2 asked launchd again and settled.
  const settled = !existsSync(receiptFile);
  if (first.injected !== 1 || typeof second.calls !== "number" || typeof first.calls !== "number" || second.calls <= first.calls || !settled) {
    notReachedOnOs(label); console.error(`    (c18: injected=${String(first.injected)}, calls=${String(first.calls)}>${String(second.calls)}, settled=${settled ? "yes" : "no"})`); return;
  }
  console.log(`    c18 tick1 failures=${String(first.failures)}; tick2 failures=${String(second.failures)}, timeout-text=${second.result === handoffLimit.UPDATE_HANDOFF_TIMEOUT ? "yes" : "no"}, receipt=removed`);
  grade(label, first.failures === 1 && second.failures === 1);
}

const runGuarded = async (labels: readonly string[], fn: () => Promise<void> | void): Promise<void> => {
  try { await fn(); }
  catch { for (const label of labels) if (!recordedLabels.has(label)) fail(label); }
};

try {
  const birthHook = writeBirthHook();
  await runGuarded([LABELS.c1Clean], runCell1Clean);
  await runGuarded([LABELS.c2Timeout], runCell2Timeout);
  await runGuarded([LABELS.c3aLateCloseExit], runCell3aLateCloseExit);
  await runGuarded([LABELS.c3bLateCloseTimers], runCell3bLateCloseTimers);
  await runGuarded([LABELS.c4aBirthControl, LABELS.c4bBirthTimeout], () => runCell4aAnd4bBirth(birthHook));
  await runGuarded([LABELS.c4cRunnerControl, LABELS.c4dRunnerCustody], () => runCell4cAnd4dMacRunner(birthHook));
  await runGuarded([LABELS.c5aKillControl, LABELS.c5bKillThrow], runCell5aAnd5bKill);
  await runGuarded([LABELS.c6aMacPure], runCell6aMacPure);
  await runGuarded([LABELS.c6bMacCleanControl, LABELS.c6cMacCleanUnknown], () => runCell6bAnd6cMacClean(birthHook));
  await runGuarded([LABELS.c7WinPure], runCell7WinPure);
  await runGuarded([LABELS.c8aWinCleanControl, LABELS.c8bWinCleanExpired], runCell8aAnd8bWinClean);
  await runGuarded([LABELS.c8cWinExpiredRetries], runCell8cWinExpiredRetries);
  await runGuarded([LABELS.c8eWinDaemonKeepsCount], runCell8eWinDaemonKeepsCount);
  await runGuarded([LABELS.c8iWinPausedNoNextAttempt], runCell8iWinPausedNoNextAttempt);
  await runGuarded([LABELS.c17CappedTimeoutNoRetryClaim], runCell17CappedTimeoutNoRetryClaim);
  await runGuarded([LABELS.c8fWinClearedInterruption], runCell8fWinClearedInterruption);
  await runGuarded([LABELS.c8gWinDrainedTimeoutText], runCell8gWinDrainedTimeoutText);
  await runGuarded([LABELS.c8hWinRestartKeepsCount], runCell8hWinRestartKeepsCount);
  await runGuarded([LABELS.c9InnerBudget], runCell9InnerBudget);
  await runGuarded([LABELS.c9bHelperTimeoutText], runCell9bHelperTimeoutText);
  await runGuarded([LABELS.c9cNoTaskWideStop], runCell9cNoTaskWideStop);
  await runGuarded([LABELS.c10LateAdmission], runCell10LateAdmission);
  await runGuarded([LABELS.c10bNextAttempt], runCell10bNextAttempt);
  await runGuarded([LABELS.c10cCaptureConsumes], runCell10cCaptureConsumes);
  await runGuarded([LABELS.c11MacGroupControl, LABELS.c11MacGroupLive], runCell11MacGroup);
  await runGuarded([LABELS.c12MacGroupReused], runCell12MacGroupReused);
  const lateResultHook = writeLateResultHook();
  await runGuarded([LABELS.c13MacLateResult], () => runCell13MacLateResult(lateResultHook));
  await runGuarded([LABELS.c14aSpawnCounterControl, LABELS.c14MacLateRunner], () => runCell14MacLateRunner(birthHook));
  await runGuarded([LABELS.c15MacSameRunnerChanged], () => runCell15MacSameRunnerChanged(lateResultHook));
  await runGuarded([LABELS.c16MacLimitAtSpawn], () => runCell16MacLimitAtSpawn(birthHook));
  const transientLaunchdHook = writeTransientLaunchdHook();
  await runGuarded([LABELS.c18MacRestartKeepsCount], () => runCell18MacRestartKeepsCount(transientLaunchdHook));
} catch {
  fail(LABELS.suiteSetup);
} finally {
  try { endOwnedHandles(); } catch { fail(LABELS.suiteTeardown); }
  if (savedCotalHome === undefined) delete process.env.COTAL_HOME; else process.env.COTAL_HOME = savedCotalHome;
  if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
  if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = savedXdg;
  try { rmSync(scratch, { recursive: true, force: true }); } catch { fail(LABELS.suiteTeardown); }
}

if (unreached) console.error(`  ${unreached} cell(s) not reached on this platform; the run is not complete`);
emitSentinel({ passed, failed });
if (failed || unreached) process.exitCode = 1;
