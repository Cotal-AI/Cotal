/**
 * The Windows cells of `update-archive-interrupt.smoke.ts`.
 *
 * What a cell can prove here is the update's REACTION to an interrupt, not that Windows sends one. A driver child runs the real release
 * archive check (`_update-archive-interrupt-driver.ts`) against a stand-in npm.cmd and raises SIGINT or SIGHUP on itself with
 * `process.emit`; the suite grades what the driver leaves behind. Windows delivers SIGINT for Ctrl-C and SIGHUP for a console close;
 * nothing here sends either. `process.kill` from another process is TerminateProcess on Windows and reaches no handler, so it cannot
 * stand in for a delivery. The one real delivery attempted is the probe: a Ctrl-Break sent to a child in its own process group through
 * PowerShell (Add-Type, no native addon), which reports NOT REACHED where the runner gives no console to share. It is information for
 * the question of SIGBREAK and does not count against the suite. It touches only the child it started.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { defaultStartToken } from "@cotal-ai/workspace";
import { smokeTelemetryOff } from "@cotal-ai/smoke-kit";

const REACH_MS = 30_000;
const EXIT_MS = 20_000;
const FOLDER = "cotal-release-check-";
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

let passed = 0;
let failed = 0;
const pass = (label: string, detail?: string): void => { passed++; console.log(`  ✓ ${label}${detail ? ` (${detail})` : ""}`); };
const fail = (label: string, detail?: string): void => { failed++; console.log(`  ✗ FAIL: ${label}${detail ? ` (${detail})` : ""}`); };
const check = (ok: boolean, label: string, detail?: string): void => (ok ? pass(label, detail) : fail(label, detail));
/** A cell that was not reached proves nothing, so it counts as a failure. */
const notReached = (label: string, why: string): void => { failed++; console.log(`  ✗ NOT REACHED ${label}: ${why}`); };

async function until(test: () => boolean, ms: number): Promise<boolean> {
  for (const end = Date.now() + ms; !test() && Date.now() < end;) await sleep(20);
  return test();
}

interface Exit { readonly code: number | null; readonly signal: NodeJS.Signals | null }

function writeStandIn(bin: string): void {
  writeFileSync(join(bin, "hang.js"), [
    `const fs = require("node:fs");`,
    `const { join } = require("node:path");`,
    `const dir = process.env.SMOKE_HANG_DIR;`,
    `fs.writeFileSync(join(dir, "hung-" + process.pid), JSON.stringify({ pid: process.pid, ppid: process.ppid }));`,
    `while (!fs.existsSync(join(dir, "release"))) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);`,
    `process.exit(1);`,
    ``,
  ].join("\n"));
  writeFileSync(join(bin, "npm.cmd"), ["@echo off", `"%SMOKE_NODE%" "%~dp0hang.js" %*`, "exit /b %ERRORLEVEL%", ""].join("\r\n"));
}

/** One driver run in its own folder. `act` runs once the check's npm tree is up and a private cache folder exists. */
async function withDriver(name: string, signal: "SIGINT" | "SIGHUP", act: (driver: ChildProcess, exited: Promise<Exit>, dir: string) => Promise<void>): Promise<{
  reached: boolean; exit: Exit | undefined; alive: number; recorded: number; folders: string[]; answered: string | undefined }> {
  const root = mkdtempSync(join(tmpdir(), `update-archive-interrupt-${name}-`));
  const bin = join(root, "bin"), dir = join(root, "run");
  mkdirSync(bin); mkdirSync(dir);
  mkdirSync(join(root, "home"));
  writeStandIn(bin);
  const tokens = new Map<number, string | undefined>();
  const alive = (): number => [...tokens].filter(([pid, token]) => token !== undefined && defaultStartToken(pid) === token).length;
  const folders = (): string[] => readdirSync(dir).filter((entry) => entry.startsWith(FOLDER));
  const driver = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), join(import.meta.dirname, "_update-archive-interrupt-driver.ts"), dir, signal], {
    env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`, SMOKE_HANG_DIR: dir, SMOKE_NODE: process.execPath, TEMP: dir, TMP: dir, COTAL_HOME: join(root, "home"), ...smokeTelemetryOff },
    stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
  });
  driver.stdout?.resume(); driver.stderr?.resume();
  let exit: Exit | undefined;
  const exited = new Promise<Exit>((done) => {
    driver.once("close", (code, sig) => { exit = { code, signal: sig }; done(exit); });
    driver.once("error", () => { exit = { code: null, signal: null }; done(exit); });
  });
  try {
    const records = (): { pid: number; ppid: number }[] => readdirSync(dir).filter((entry) => entry.startsWith("hung-")).flatMap((entry) => {
      try { return [JSON.parse(readFileSync(join(dir, entry), "utf8")) as { pid: number; ppid: number }]; } catch { return []; }
    });
    const reached = await until(() => {
      for (const record of records()) for (const pid of [record.pid, record.ppid]) if (pid > 4 && pid !== process.pid && !tokens.has(pid)) tokens.set(pid, defaultStartToken(pid));
      return exit !== undefined || (tokens.size >= 2 && [...tokens.values()].every((token) => token !== undefined) && folders().length > 0);
    }, REACH_MS) && exit === undefined;
    if (reached) {
      await act(driver, exited, dir);
      await Promise.race([exited, sleep(EXIT_MS)]);
      await until(() => alive() === 0, 5000);
    }
    const answered = existsSync(join(dir, "answered")) ? readFileSync(join(dir, "answered"), "utf8") : undefined;
    return { reached, exit, alive: alive(), recorded: tokens.size, folders: folders(), answered };
  } finally {
    writeFileSync(join(dir, "release"), "1");
    if (exit === undefined) driver.kill();
    await Promise.race([exited, sleep(5000)]);
    await until(() => alive() === 0, 5000);
    for (const [pid, token] of tokens) if (token !== undefined && defaultStartToken(pid) === token) { try { process.kill(pid, "SIGKILL"); } catch { /* it ended first */ } }
    try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* a file a leftover process still holds */ }
  }
}

async function reaction(signal: "SIGINT" | "SIGHUP"): Promise<void> {
  const proof = `a driver raising ${signal} on itself (the reaction, not a delivery by Windows)`;
  const run = await withDriver(signal.toLowerCase(), signal, async (_driver, _exited, dir) => { writeFileSync(join(dir, "go"), "1"); });
  const control = `${signal}: control: the check's npm tree is running and its cache folder exists`;
  if (!run.reached) {
    notReached(control, "the stand-in did not start or the driver ended first");
    return;
  }
  pass(control);
  console.log(`  driver exit (${signal}): code=${run.exit?.code ?? "null"}, signal=${run.exit?.signal ?? "null"}, answered=${run.answered ?? "no"}`);
  check(run.alive === 0, `${signal}: no process of the npm tree is left, by pid and start token, after ${proof}`, `alive=${run.alive}, recorded=${run.recorded}`);
  check(run.folders.length === 0, `${signal}: no cotal-release-check folder is left after ${proof}`, `remaining=${run.folders.length}`);
  check(run.exit?.code === 1 && run.answered === undefined, `${signal}: the driver ends with status 1, the status Windows gives a terminated process, and the check never answers`, `code=${run.exit?.code ?? "null"}`);
}

/** Another process's SIGTERM is TerminateProcess on Windows: the handler does not run, so the check's cache folder is left. */
async function sigtermAbsent(): Promise<void> {
  const run = await withDriver("sigterm", "SIGINT", async (driver, exited) => { driver.kill("SIGTERM"); await exited; });
  const label = "SIGTERM: sent from another process, it ends the driver without running the interrupt handler, so the cache folder is left (Windows itself never raises SIGTERM; that rests on the Node documentation)";
  if (!run.reached) notReached(label, "the stand-in did not start or the driver ended first");
  else check(run.exit?.signal === "SIGTERM" && run.folders.length === 1 && run.answered === undefined, label, `signal=${run.exit?.signal ?? "null"}, folders=${run.folders.length}`);
}

const PROBE_SCRIPT = [
  `param($Node, $Helper, $Dir)`,
  `Add-Type -TypeDefinition @'`,
  `using System; using System.Runtime.InteropServices;`,
  `public static class Probe {`,
  `  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] public struct SI { public int cb; public string r, d, t; public int x, y, xs, ys, xc, yc, fa, fl; public short sw, cb2; public IntPtr r2, i, o, e; }`,
  `  [StructLayout(LayoutKind.Sequential)] public struct PI { public IntPtr hp, ht; public int pid, tid; }`,
  `  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool CreateProcess(string app, string cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref SI si, out PI pi);`,
  `  [DllImport("kernel32.dll", SetLastError = true)] static extern bool GenerateConsoleCtrlEvent(uint ev, uint group);`,
  `  public static int Start(string app, string cmd) { SI si = new SI(); si.cb = Marshal.SizeOf(typeof(SI)); PI pi; return CreateProcess(app, cmd, IntPtr.Zero, IntPtr.Zero, true, 0x200, IntPtr.Zero, null, ref si, out pi) ? pi.pid : -Marshal.GetLastWin32Error(); }`,
  `  public static int Break(int pid) { return GenerateConsoleCtrlEvent(1, (uint)pid) ? 0 : Marshal.GetLastWin32Error(); }`,
  `}`,
  `'@`,
  `$pid2 = [Probe]::Start($Node, '"' + $Node + '" "' + $Helper + '" "' + $Dir + '"')`,
  `if ($pid2 -lt 0) { Set-Content (Join-Path $Dir 'verdict') ('start-failed ' + $pid2); exit 0 }`,
  `Set-Content (Join-Path $Dir 'helper-pid') $pid2`,
  `for ($i = 0; $i -lt 250 -and -not (Test-Path (Join-Path $Dir 'listening')); $i++) { Start-Sleep -Milliseconds 20 }`,
  `$err = [Probe]::Break($pid2)`,
  `if ($err -ne 0) { Set-Content (Join-Path $Dir 'verdict') ('no-console ' + $err); exit 0 }`,
  `for ($i = 0; $i -lt 250 -and -not (Test-Path (Join-Path $Dir 'got-break')); $i++) { Start-Sleep -Milliseconds 20 }`,
  `Set-Content (Join-Path $Dir 'verdict') ($(if (Test-Path (Join-Path $Dir 'got-break')) { 'delivered' } else { 'sent-not-received' }))`,
  ``,
].join("\r\n");

const PROBE_HELPER = [
  `const fs = require("node:fs"); const { join } = require("node:path");`,
  `const dir = process.argv[2];`,
  `process.on("SIGBREAK", () => { fs.writeFileSync(join(dir, "got-break"), "1"); process.exit(0); });`,
  `fs.writeFileSync(join(dir, "listening"), "1");`,
  `setTimeout(() => process.exit(2), 15000);`,
  ``,
].join("\n");

/** Ctrl-Break to a child in its own process group, the one real delivery a hosted runner might allow. Informational: it grades nothing else. */
async function deliveryProbe(): Promise<void> {
  const label = "delivery probe: a Ctrl-Break sent to a child in its own process group reaches that child's SIGBREAK listener";
  const dir = mkdtempSync(join(tmpdir(), "update-archive-interrupt-probe-"));
  const script = join(dir, "probe.ps1"), helper = join(dir, "helper.js");
  writeFileSync(script, PROBE_SCRIPT);
  writeFileSync(helper, PROBE_HELPER);
  const powershell = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, process.execPath, helper, dir], { stdio: "ignore", windowsHide: true });
  const done = new Promise<void>((resolve) => { powershell.once("close", () => resolve()); powershell.once("error", () => resolve()); });
  try {
    await Promise.race([done, sleep(30_000)]);
    const verdict = existsSync(join(dir, "verdict")) ? readFileSync(join(dir, "verdict"), "utf8").trim() : "none";
    console.log(`  delivery probe verdict: ${verdict}`);
    if (verdict === "delivered") pass(label);
    else console.log(`  NOT REACHED ${label}: the runner gives the suite no console to share with a child`);
  } finally {
    powershell.kill();
    const helperPid = existsSync(join(dir, "helper-pid")) ? Number(readFileSync(join(dir, "helper-pid"), "utf8").trim()) : 0;
    if (helperPid > 4 && !existsSync(join(dir, "got-break"))) { try { process.kill(helperPid, "SIGKILL"); } catch { /* it ended first */ } }
    await sleep(200);
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* a file a leftover process still holds */ }
  }
}

export async function runWindowsInterruptCells(): Promise<{ passed: number; failed: number }> {
  await deliveryProbe();
  await reaction("SIGINT");
  await reaction("SIGHUP");
  await sigtermAbsent();
  return { passed, failed };
}
