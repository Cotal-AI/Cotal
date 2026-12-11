/**
 * The background service's own waits survive the computer sleeping. Daemon startup recovery takes the
 * installation lock back after it suspended it, and an update waits for a native recovery to put its
 * service receipt back; both kept a wall-clock deadline, so a clock that jumped while the computer slept
 * spent the whole wait at once and the next check refused while the other process was still finishing.
 *
 * The jump is injected: `Date.now` reads 900 s later from 150 ms after the waiter starts, while its
 * pauses are real. The other process is a child that holds its lock for a fixed time on its own clock.
 *
 *  1. A suspended daemon closure scope takes the installation lock back after the wake, once the
 *     holder releases it.
 *  2. On Linux, an update waits for a startup recovery that releases its receipt lock after the wake,
 *     then runs its check.
 *  3. Control: with no wake, the scope still waits for the holder and takes the lock back.
 *
 * Run: pnpm smoke:lock-wake-daemon
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emitSentinel } from "@cotal-ai/smoke-kit";

for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
const home = mkdtempSync(join(tmpdir(), "cotal-wake-daemon-"));
process.env.COTAL_HOME = join(home, "cotal");
mkdirSync(process.env.COTAL_HOME, { recursive: true });

const { claimSuspendableDaemonClosure, startupRecoveryParkedReceiptFile, startupRecoveryReceiptLockFile, withStartupReceiptForUpdate } =
  await import("../daemon/startup-recovery.js");
const core = import.meta.resolve("@cotal-ai/core");

let passed = 0, failed = 0;
async function check(name: string, run: () => Promise<void> | void): Promise<void> {
  try { await run(); passed++; console.log(`  ✓ ${name}`); }
  catch (error) { failed++; console.error(`  ✗ FAIL: ${name}`, error instanceof Error ? error.message.slice(0, 300) : error); }
}
function expect(cond: boolean, detail: unknown): void {
  if (!cond) throw new Error(JSON.stringify(detail));
}

const JUMP_MS = 900_000;
const JUMP_AFTER_MS = 150;
const children: ChildProcess[] = [];

/** A child that takes `path` at once and releases it after `holdMs` on its own clock, then exits. */
async function holder(path: string, holdMs: number): Promise<{ done: Promise<void> }> {
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    const { acquireLock } = await import(${JSON.stringify(core)});
    const held = acquireLock(${JSON.stringify(path)}, { waitMs: 0, label: "fixture holder" });
    process.stdout.write("held\\n");
    setTimeout(() => { held.release(); process.exit(0); }, ${holdMs});
  `], { stdio: ["ignore", "pipe", "inherit"] });
  children.push(child);
  await new Promise<void>((resolve, reject) => {
    child.stdout!.once("data", () => resolve());
    child.once("exit", (code) => reject(new Error(`holder exited ${code} before holding`)));
  });
  return { done: new Promise<void>((resolve) => child.once("exit", () => resolve())) };
}

/** Date.now reads 900 s later from JUMP_AFTER_MS after `run` starts, as when the computer slept. */
async function withWake<T>(run: () => Promise<T> | T): Promise<T> {
  const real = Date.now;
  const from = performance.now();
  Date.now = () => real.call(Date) + (performance.now() - from >= JUMP_AFTER_MS ? JUMP_MS : 0);
  try { return await run(); }
  finally { Date.now = real; }
}

async function outcome<T>(run: () => Promise<T>): Promise<{ ok: boolean; value?: T; error?: Error; ms: number }> {
  const started = performance.now();
  try { return { ok: true, value: await run(), ms: performance.now() - started }; }
  catch (e) { return { ok: false, error: e as Error, ms: performance.now() - started }; }
}
const shown = (r: { ok: boolean; value?: unknown; error?: Error; ms: number }) =>
  ({ ok: r.ok, value: r.value, ms: Math.round(r.ms), error: r.error?.message.slice(0, 200) });

/** A scope over a fixture lock file whose first claim is a no-op, so `suspend` starts with nothing held. */
function scopeOver(lockFile: string) {
  const env: NodeJS.ProcessEnv = {};
  return claimSuspendableDaemonClosure({ claim: () => () => {}, lockFile, env, defaultReacquireWaitMs: 10_000 });
}

try {
  await check("a suspended daemon closure scope takes the installation lock back after the wake", async () => {
    const lockFile = join(home, "closure-wake.lock");
    const scope = scopeOver(lockFile);
    const h = await holder(lockFile, 1_000);
    const r = await withWake(() => outcome(() => scope.suspend(async () => "recovered")));
    scope.release();
    await h.done;
    expect(r.ok && r.value === "recovered", shown(r));
  });

  await check("an update waits for a startup recovery that releases its receipt lock after the wake", async () => {
    if (process.platform !== "linux") return;
    const paths = { state: join(home, "daemon-state") };
    mkdirSync(paths.state, { recursive: true });
    writeFileSync(startupRecoveryParkedReceiptFile(paths), "{}\n");
    const h = await holder(startupRecoveryReceiptLockFile(paths), 1_000);
    const r = await withWake(() => outcome(() => withStartupReceiptForUpdate(paths, () => true)));
    await h.done;
    expect(r.ok && r.value === true, shown(r));
  });

  await check("control: with no wake the scope waits for the holder and takes the lock back", async () => {
    const lockFile = join(home, "closure-control.lock");
    const scope = scopeOver(lockFile);
    const h = await holder(lockFile, 600);
    const r = await outcome(() => scope.suspend(async () => "recovered"));
    scope.release();
    await h.done;
    expect(r.ok && r.value === "recovered" && r.ms >= 400, shown(r));
  });
} finally {
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  rmSync(home, { recursive: true, force: true });
}

console.log(`\nlock-wake-daemon.smoke: ${passed} passed, ${failed} failed`);
emitSentinel({ passed, failed });
if (failed > 0 || passed !== 3) process.exitCode = 1;
