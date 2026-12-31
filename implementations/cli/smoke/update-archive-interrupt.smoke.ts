/** Interrupting `cotal update --self` with SIGINT or SIGTERM while the release archive check runs must stop
 *  every process of the check's npm tree and remove every `cotal-release-check-*` folder before
 *  exiting. Drives the real CLI binary against a stand-in npm that answers `@latest` and hangs on
 *  the archive check's versioned metadata read with a child helper in the same process group.
 *  Never touches the network, never prints child output, and signals only recorded positive PIDs.
 *  Run: pnpm smoke:update-archive-interrupt
 */
import { spawn, type ChildProcess } from "node:child_process";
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
  type Dirent,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { emitSentinel, smokeTelemetryOff } from "@cotal-ai/smoke-kit";

if (process.platform === "win32") {
  const { runWindowsInterruptCells } = await import("./_update-archive-interrupt-win32.js");
  const { passed, failed } = await runWindowsInterruptCells();
  console.log(`\nupdate-archive-interrupt.smoke: ${passed} passed, ${failed} failed`);
  emitSentinel({ passed, failed });
  process.exit(failed > 0 ? 1 : 0);
}

const FAKE_TARGET_VERSION = "99.0.0";
const REACH_TIMEOUT_MS = 30_000;
const EXIT_TIMEOUT_MS = 15_000;
const CLEANUP_WAIT_MS = 3_000;
const SETTLE_MS = 300;
const HAND_OFF_MS = 200;

const CONTROL_LABEL = "control: release archive check reached stand-in npm and created a private cache folder";
const NPM_TREE_CELL = "no process of the npm tree is left after the signal";
const CACHE_FOLDER_CELL = "no cotal-release-check folder is left after the signal";
const EXIT_CELL = "the update exits with the signal's own status";
const label = (cell: string, signal: string): string => `${signal}: ${cell}`;

interface RecordedProcess {
  readonly pid: number;
  readonly role: "npm" | "child";
  readonly parentPid: number;
  readonly target: boolean;
}

interface CliExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

let passed = 0;
let failed = 0;

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

function recordPass(label: string, detail?: string): void {
  passed++;
  console.log(`  ✓ ${label}${detail ? ` (${detail})` : ""}`);
}

function recordFail(label: string, detail?: string): void {
  failed++;
  console.log(`  ✗ FAIL: ${label}${detail ? ` (${detail})` : ""}`);
}

function recordNotReached(label: string, reason: string): void {
  failed++;
  console.log(`  ✗ NOT REACHED: ${label} (${reason})`);
}

function isAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function signalPositivePid(pid: number, signal: "SIGTERM" | "SIGKILL"): void {
  if (!Number.isSafeInteger(pid) || pid <= 1) return;
  try {
    process.kill(pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

function readRecordedProcesses(hangDir: string): RecordedProcess[] {
  if (!existsSync(hangDir)) return [];
  const rows: RecordedProcess[] = [];
  for (const name of readdirSync(hangDir)) {
    if (!name.startsWith("pid-") || !name.endsWith(".json")) continue;
    try {
      const parsed = JSON.parse(readFileSync(join(hangDir, name), "utf8")) as Partial<RecordedProcess>;
      if (
        typeof parsed.pid === "number" &&
        Number.isSafeInteger(parsed.pid) &&
        parsed.pid > 1 &&
        (parsed.role === "npm" || parsed.role === "child") &&
        typeof parsed.parentPid === "number" &&
        typeof parsed.target === "boolean"
      ) {
        rows.push({
          pid: parsed.pid,
          role: parsed.role,
          parentPid: parsed.parentPid,
          target: parsed.target,
        });
      }
    } catch {
      /* ignore a record that is not yet complete */
    }
  }
  return rows;
}

function findReleaseCheckFolders(baseDir: string, maxDepth = 3): string[] {
  const found: string[] = [];
  const walk = (dir: string, depth: number): void => {
    if (depth > maxDepth) return;
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const full = join(dir, entry.name);
      if (entry.name.startsWith("cotal-release-check-")) found.push(full);
      else walk(full, depth + 1);
    }
  };
  walk(baseDir, 0);
  return found;
}

/** One fixed-label line about a folder the interrupt left: how many entries of each kind it holds, and which archive check it belonged to
 *  according to the stand-in's own record of the npm process named by its `.worker-<pid>` entry. No name, pid or path is printed. */
function leftoverFolderLine(folder: string, recorded: readonly RecordedProcess[]): string {
  let names: string[];
  try {
    names = readdirSync(folder);
  } catch {
    return "  leftover folder: entries=unreadable check=unknown";
  }
  const workers = names.filter((name) => /^\.worker-[1-9]\d*$/.test(name));
  const counts = {
    owner: names.filter((name) => name === ".owner").length,
    worker: workers.length,
    cacache: names.filter((name) => name === "_cacache").length,
    other: names.length - names.filter((name) => name === ".owner" || name === "_cacache").length - workers.length,
  };
  const npm = workers.length === 1 ? recorded.find((row) => row.role === "npm" && row.pid === Number(workers[0]!.slice(".worker-".length))) : undefined;
  const check = npm === undefined ? "unknown" : npm.target ? "target" : "recovery";
  return `  leftover folder: owner=${counts.owner} worker=${counts.worker} cacache=${counts.cacache} other=${counts.other} check=${check}`;
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {
    await sleep(25);
  }
  return predicate();
}

function writeStandInNpm(stubBin: string, hangDir: string, releaseFile: string): void {
  symlinkSync(process.execPath, join(stubBin, "node"));
  const workerPath = join(stubBin, "npm-worker.cjs");
  const workerScript = [
    'const fs = require("node:fs");',
    'const path = require("node:path");',
    "const [dir, rel, parentPid, flag] = process.argv.slice(2);",
    'const tmp = path.join(dir, "tmp-child-" + process.pid + ".json");',
    'const dst = path.join(dir, "pid-" + process.pid + ".json");',
    'fs.writeFileSync(tmp, JSON.stringify({ pid: process.pid, role: "child", parentPid: Number(parentPid), target: flag === "1" }));',
    "fs.renameSync(tmp, dst);",
    "const end = Date.now() + 90_000;",
    "const timer = setInterval(() => {",
    "  if (fs.existsSync(rel) || Date.now() >= end) {",
    "    clearInterval(timer);",
    "    process.exit(0);",
    "  }",
    "}, 25);",
    "",
  ].join("\n");
  writeFileSync(workerPath, workerScript, { mode: 0o700 });

  const npmScript = [
    "#!/usr/bin/env node",
    'const fs = require("node:fs");',
    'const path = require("node:path");',
    'const cp = require("node:child_process");',
    `const hangDir = ${JSON.stringify(hangDir)};`,
    `const releaseFile = ${JSON.stringify(releaseFile)};`,
    `const workerPath = ${JSON.stringify(workerPath)};`,
    `const fakeTarget = ${JSON.stringify(FAKE_TARGET_VERSION)};`,
    "const args = process.argv.slice(2);",
    'if (args[0] === "view" && args[1] === "cotal-ai@latest") {',
    '  process.stdout.write(JSON.stringify(fakeTarget) + "\\n");',
    "  process.exit(0);",
    "}",
    'if (args.includes("--version")) {',
    '  process.stdout.write("10.0.0\\n");',
    "  process.exit(0);",
    "}",
    'if (args[0] === "view" && typeof args[1] === "string" && args[1].startsWith("cotal-ai@")) {',
    '  const isTarget = args[1] === ("cotal-ai@" + fakeTarget);',
    '  const worker = cp.spawn(process.execPath, [workerPath, hangDir, releaseFile, String(process.pid), isTarget ? "1" : "0"], { stdio: "ignore" });',
    "  worker.unref();",
    '  const tmpSelf = path.join(hangDir, "tmp-npm-" + process.pid + ".json");',
    '  const dstSelf = path.join(hangDir, "pid-" + process.pid + ".json");',
    '  fs.writeFileSync(tmpSelf, JSON.stringify({ pid: process.pid, role: "npm", parentPid: process.ppid, target: isTarget }));',
    "  fs.renameSync(tmpSelf, dstSelf);",
    "  const end = Date.now() + 90_000;",
    "  const timer = setInterval(() => {",
    "    if (fs.existsSync(releaseFile) || Date.now() >= end) {",
    "      clearInterval(timer);",
    "      process.exit(0);",
    "    }",
    "  }, 25);",
    "} else {",
    "  process.exit(1);",
    "}",
    "",
  ].join("\n");
  writeFileSync(join(stubBin, "npm"), npmScript, { mode: 0o755 });
}

function collectPositivePids(hangDir: string, cli: ChildProcess | undefined): number[] {
  const pids = new Set<number>();
  for (const row of readRecordedProcesses(hangDir)) pids.add(row.pid);
  if (cli?.pid !== undefined && Number.isSafeInteger(cli.pid) && cli.pid > 1) pids.add(cli.pid);
  return [...pids];
}

async function cleanupRecordedPids(
  hangDir: string,
  releaseFile: string,
  cli: ChildProcess | undefined,
): Promise<number> {
  try {
    writeFileSync(releaseFile, "release\n");
  } catch {
    /* temp root may already be absent */
  }
  await waitFor(
    () => collectPositivePids(hangDir, cli).every((pid) => !isAlive(pid)),
    CLEANUP_WAIT_MS,
  );
  for (const pid of collectPositivePids(hangDir, cli)) {
    if (isAlive(pid)) signalPositivePid(pid, "SIGTERM");
  }
  await sleep(SETTLE_MS);
  for (const pid of collectPositivePids(hangDir, cli)) {
    if (isAlive(pid)) signalPositivePid(pid, "SIGKILL");
  }
  await sleep(200);
  return collectPositivePids(hangDir, cli).filter((pid) => isAlive(pid)).length;
}

/** One interrupted update in a fresh home, ending with every recorded process stopped and the home removed. */
async function runInterrupt(signal: "SIGINT" | "SIGTERM"): Promise<void> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cotal-update-archive-interrupt-")));
  chmodSync(root, 0o700);

  const homeDir = join(root, "home");
  const cotalHome = join(homeDir, ".cotal");
  const xdgConfig = join(root, "config");
  const xdgData = join(root, "data");
  const xdgState = join(root, "state");
  const xdgCache = join(root, "cache");
  const runtimeDir = join(root, "run");
  const childTmp = join(root, "tmp");
  const npmCache = join(root, "npm-cache");
  const stubBin = join(root, "bin");
  const hangDir = join(root, "hang");
  const workDir = join(root, "work");
  const releaseFile = join(root, "release");

  let cli: ChildProcess | undefined;
  let leftoverCount = 0;

  try {
    for (const dir of [
      homeDir,
      cotalHome,
      xdgConfig,
      join(xdgConfig, "cotal"),
      xdgData,
      xdgState,
      xdgCache,
      runtimeDir,
      childTmp,
      npmCache,
      stubBin,
      hangDir,
      workDir,
    ]) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    writeFileSync(join(root, "user.npmrc"), "");
    writeFileSync(join(root, "global.npmrc"), "");
    writeStandInNpm(stubBin, hangDir, releaseFile);

    const env: NodeJS.ProcessEnv = {
      PATH: `${stubBin}${delimiter}${process.env.PATH ?? "/usr/bin:/bin"}`,
      HOME: homeDir,
      COTAL_HOME: cotalHome,
      XDG_CONFIG_HOME: xdgConfig,
      XDG_DATA_HOME: xdgData,
      XDG_STATE_HOME: xdgState,
      XDG_CACHE_HOME: xdgCache,
      XDG_RUNTIME_DIR: runtimeDir,
      TMPDIR: childTmp,
      TMP: childTmp,
      TEMP: childTmp,
      npm_config_cache: npmCache,
      npm_config_userconfig: join(root, "user.npmrc"),
      npm_config_globalconfig: join(root, "global.npmrc"),
      npm_config_update_notifier: "false",
      COTAL_NO_UPDATE_CHECK: "1",
      ...smokeTelemetryOff,
    };

    const state: { exit: CliExit | undefined } = { exit: undefined };
    const spawned = spawn(process.execPath, [binary, "update", "--self"], {
      cwd: workDir,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    cli = spawned;
    // Drain child streams without storing or printing anything the child emits.
    spawned.stdout?.resume();
    spawned.stderr?.resume();
    const exited = new Promise<CliExit>((done) => {
      const finish = (exit: CliExit): void => {
        if (state.exit !== undefined) return;
        state.exit = exit;
        done(exit);
      };
      spawned.once("close", (code, exitSignal) => finish({ code, signal: exitSignal }));
      spawned.once("error", () => finish({ code: null, signal: null }));
    });

    await waitFor(() => {
      if (state.exit !== undefined) return true;
      const recs = readRecordedProcesses(hangDir);
      const hasTargetNpm = recs.some((row) => row.role === "npm" && row.target);
      const hasTargetChild = recs.some((row) => row.role === "child" && row.target);
      return hasTargetNpm && hasTargetChild && findReleaseCheckFolders(childTmp).length > 0;
    }, REACH_TIMEOUT_MS);

    if (state.exit === undefined) await sleep(HAND_OFF_MS);

    const earlyExit = state.exit;
    const recsBefore = readRecordedProcesses(hangDir);
    const cachesBefore = findReleaseCheckFolders(childTmp);
    const npmBefore = recsBefore.filter((row) => row.role === "npm");
    const childBefore = recsBefore.filter((row) => row.role === "child");
    const targetReached =
      earlyExit === undefined &&
      npmBefore.some((row) => row.target) &&
      childBefore.some((row) => row.target) &&
      cachesBefore.length > 0;

    if (!targetReached) {
      const reason = earlyExit !== undefined
        ? `cli-exited-before-archive-check: code=${earlyExit.code ?? "null"}, signal=${earlyExit.signal ?? "null"}, npm=${npmBefore.length}, child=${childBefore.length}, caches=${cachesBefore.length}`
        : `timed-out-before-archive-check: npm=${npmBefore.length}, child=${childBefore.length}, caches=${cachesBefore.length}`;
      recordNotReached(label(CONTROL_LABEL, signal), reason);
      recordNotReached(label(NPM_TREE_CELL, signal), "archive-check-not-reached");
      recordNotReached(label(CACHE_FOLDER_CELL, signal), "archive-check-not-reached");
      recordNotReached(label(EXIT_CELL, signal), "archive-check-not-reached");
    } else {
      recordPass(
        label(CONTROL_LABEL, signal),
        `npm=${npmBefore.length}, child=${childBefore.length}, caches=${cachesBefore.length}`,
      );

      spawned.kill(signal);
      const settled = await Promise.race([
        exited,
        sleep(EXIT_TIMEOUT_MS).then(() => undefined),
      ]);

      if (settled === undefined) {
        recordNotReached(label(NPM_TREE_CELL, signal), `cli-did-not-exit-after-${signal}`);
        recordNotReached(label(CACHE_FOLDER_CELL, signal), `cli-did-not-exit-after-${signal}`);
        recordNotReached(label(EXIT_CELL, signal), `cli-did-not-exit-after-${signal}`);
      } else {
        await sleep(SETTLE_MS);
        const recsAfter = readRecordedProcesses(hangDir);
        const uniquePids = [...new Set(recsAfter.map((row) => row.pid))];
        const alivePids = uniquePids.filter((pid) => isAlive(pid));
        const remainingCaches = findReleaseCheckFolders(childTmp);

        console.log(
          `  cli-interrupt-exit (${signal}): code=${settled.code ?? "null"}, signal=${settled.signal ?? "null"}`,
        );

        if (alivePids.length === 0) {
          recordPass(label(NPM_TREE_CELL, signal), `alive=0, recorded=${uniquePids.length}`);
        } else {
          recordFail(label(NPM_TREE_CELL, signal), `alive=${alivePids.length}, recorded=${uniquePids.length}`);
        }

        if (remainingCaches.length === 0) {
          recordPass(label(CACHE_FOLDER_CELL, signal), "remaining=0");
        } else {
          recordFail(label(CACHE_FOLDER_CELL, signal), `remaining=${remainingCaches.length}`);
          for (const folder of remainingCaches) console.log(leftoverFolderLine(folder, recsAfter));
        }

        const status = { SIGINT: 130, SIGTERM: 143 }[signal];
        if (settled.signal === signal || settled.code === status) recordPass(label(EXIT_CELL, signal), `code=${settled.code ?? "null"}, signal=${settled.signal ?? "null"}`);
        else recordFail(label(EXIT_CELL, signal), `code=${settled.code ?? "null"}, signal=${settled.signal ?? "null"}`);
      }
    }
  } finally {
    leftoverCount = await cleanupRecordedPids(hangDir, releaseFile, cli);
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
  console.log(`  leftover-recorded-pids (${signal}): ${leftoverCount}`);
}

const repo = resolve(import.meta.dirname, "../../..");
const binary = join(repo, "bin", "dist", "cotal.js");

if (!existsSync(binary)) {
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    for (const cell of [CONTROL_LABEL, NPM_TREE_CELL, CACHE_FOLDER_CELL, EXIT_CELL]) recordNotReached(label(cell, signal), "missing-built-cli");
  }
  console.log("  leftover-recorded-pids: 0");
  console.log(`\nupdate-archive-interrupt.smoke: ${passed} passed, ${failed} failed`);
  emitSentinel({ passed, failed });
  process.exitCode = 1;
} else {
  for (const signal of ["SIGINT", "SIGTERM"] as const) await runInterrupt(signal);
  console.log(`\nupdate-archive-interrupt.smoke: ${passed} passed, ${failed} failed`);
  emitSentinel({ passed, failed });
  process.exitCode = failed > 0 ? 1 : 0;
}
