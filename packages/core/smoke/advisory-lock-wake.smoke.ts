/**
 * A lock wait survives the computer sleeping. Both waiters took `deadline = Date.now() + waitMs`, so a
 * wall clock that jumped while the computer slept spent the whole budget at once: the first try after
 * the wake found the holder still there and refused, without waiting at all.
 *
 * A wait counts only the time it spent polling. Each pause is charged what it asked for, or the time it
 * measured when that is longer by no more than a grace of one poll interval; a pause that measured far
 * longer (a sleep, a stopped process, a forward clock step) or negative (a backward step) is charged
 * what it asked for.
 *
 * The jump is injected: the suite replaces `Date.now` so that it reads 900 s later from the second read
 * after the waiter first reports waiting, that is, during its first pause. The waiters' own pauses are
 * real and short (POLL_MS), and the holders are child processes that hold for a fixed time on their own
 * clock.
 *
 *  1-4. The charge for one pause: as asked, a wake capped at asked + grace, a backward step charged as
 *       asked, lateness within the grace charged as measured.
 *  5-6. acquireLockAsync with the jump: a holder that releases soon after is reached; a holder that never
 *       releases is refused only after the waiter polled for its whole budget, naming the holder.
 *  7-8. The same for acquireLock.
 *  9.   A stale lock whose reclaimer is still working, with the jump: the async waiter reaches the lock.
 * 10-11. Controls with no jump: each waiter refuses a held lock after its budget, as before.
 *
 * Run: pnpm smoke:advisory-lock-wake
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emitSentinel } from "@cotal-ai/smoke-kit";

// The shipped build, as an embedder loads it.
const { acquireLock, acquireLockAsync } = await import("../dist/advisory-lock.js");
const budgetModule = await import("../dist/wait-budget.js" as string).catch((e: unknown) => e as Error);

let passed = 0, failed = 0;
async function check(name: string, run: () => Promise<void> | void): Promise<void> {
  try { await run(); passed++; console.log(`  ✓ ${name}`); }
  catch (error) { failed++; console.error(`  ✗ FAIL: ${name}`, error instanceof Error ? error.message : error); }
}
function expect(cond: boolean, detail: unknown): void {
  if (!cond) throw new Error(JSON.stringify(detail));
}

const WAIT_MS = 600;
const POLL_MS = 20;
const JUMP_MS = 900_000;
/** A holder that releases this long after it took the lock, on its own clock. */
const SHORT_HOLD_MS = 300;
const LONG_HOLD_MS = 30_000;
const root = mkdtempSync(join(tmpdir(), "cotal-lock-wake-"));
const dist = new URL("../dist/advisory-lock.js", import.meta.url).href;
const children: ChildProcess[] = [];

/** A live process holding `path` for `holdMs`, then releasing it. */
async function liveHolder(path: string, holdMs: number): Promise<{ pid: number; done: Promise<void> }> {
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    const { acquireLock } = await import(${JSON.stringify(dist)});
    const held = acquireLock(${JSON.stringify(path)}, { waitMs: 0 });
    process.stdout.write("held\\n");
    setTimeout(() => { held.release(); process.exit(0); }, ${holdMs});
  `], { stdio: ["ignore", "pipe", "inherit"] });
  children.push(child);
  await new Promise<void>((resolve, reject) => {
    child.stdout!.once("data", () => resolve());
    child.once("exit", (code) => reject(new Error(`holder exited ${code} before holding`)));
  });
  return { pid: child.pid as number, done: new Promise<void>((resolve) => child.once("exit", () => resolve())) };
}

/** A stale canonical lock, as a crashed owner leaves it. */
function staleLock(path: string): void {
  const gone = spawnSync(process.execPath, ["-e", ""]).pid;
  writeFileSync(path, `${JSON.stringify({ pid: gone, start: "0", nonce: "gone", ts: Date.now() })}\n`);
}

/** From the second Date.now read after the waiter's first onWait, the clock reads 900 s later, as when
 *  the computer slept during the waiter's first pause. Restored after `run`. */
async function withWake<T>(run: (onWait: () => void) => Promise<T> | T): Promise<T> {
  const real = Date.now;
  let reads = -1;
  Date.now = () => {
    if (reads >= 0) reads++;
    return real.call(Date) + (reads >= 2 ? JUMP_MS : 0);
  };
  try { return await run(() => { if (reads < 0) reads = 0; }); }
  finally { Date.now = real; }
}

async function outcome(run: () => Promise<{ release(): void }> | { release(): void }): Promise<{ acquired: boolean; error?: Error; ms: number }> {
  const started = performance.now();
  try {
    (await run()).release();
    return { acquired: true, ms: performance.now() - started };
  } catch (e) {
    return { acquired: false, error: e as Error, ms: performance.now() - started };
  }
}

try {
  const budget = budgetModule instanceof Error ? undefined : budgetModule as { sleepCharge(askedMs: number, measuredMs: number, graceMs: number): number };
  const charge = (asked: number, measured: number, grace: number) => {
    if (!budget) throw new Error(`the wait budget module is not built: ${(budgetModule as Error).message.split("\n")[0]}`);
    return budget.sleepCharge(asked, measured, grace);
  };
  await check("a pause that took as long as it asked is charged in full", () => {
    expect(charge(200, 200, 200) === 200, charge(200, 200, 200));
  });
  await check("a pause that measured a wake is charged what it asked plus the grace", () => {
    expect(charge(200, 2_000_000, 200) === 400, charge(200, 2_000_000, 200));
  });
  await check("a pause across a backward clock step is charged what it asked", () => {
    expect(charge(200, -5_000, 200) === 200, charge(200, -5_000, 200));
  });
  await check("lateness within the grace is charged as measured", () => {
    expect(charge(200, 300, 200) === 300, charge(200, 300, 200));
  });

  await check("acquireLockAsync after a wake reaches a holder that releases soon after", async () => {
    const path = join(root, "async-short.lock");
    const holder = await liveHolder(path, SHORT_HOLD_MS);
    const r = await withWake((onWait) => outcome(() => acquireLockAsync(path, { waitMs: WAIT_MS, pollMs: POLL_MS, onWait })));
    await holder.done;
    expect(r.acquired, { error: r.error?.message.slice(0, 160), ms: Math.round(r.ms) });
  });
  await check("acquireLockAsync after a wake refuses a holder only after polling for its whole budget, naming it", async () => {
    const path = join(root, "async-long.lock");
    const holder = await liveHolder(path, LONG_HOLD_MS);
    const r = await withWake((onWait) => outcome(() => acquireLockAsync(path, { waitMs: WAIT_MS, pollMs: POLL_MS, onWait })));
    expect(!r.acquired && r.ms >= WAIT_MS * 0.8 && r.error!.message.includes(`pid ${holder.pid}`),
      { acquired: r.acquired, ms: Math.round(r.ms), budget: WAIT_MS, error: r.error?.message.slice(0, 160) });
  });
  await check("acquireLock after a wake reaches a holder that releases soon after", async () => {
    const path = join(root, "sync-short.lock");
    const holder = await liveHolder(path, SHORT_HOLD_MS);
    const r = await withWake((onWait) => outcome(() => acquireLock(path, { waitMs: WAIT_MS, pollMs: POLL_MS, onWait })));
    await holder.done;
    expect(r.acquired, { error: r.error?.message.slice(0, 160), ms: Math.round(r.ms) });
  });
  await check("acquireLock after a wake refuses a holder only after polling for its whole budget, naming it", async () => {
    const path = join(root, "sync-long.lock");
    const holder = await liveHolder(path, LONG_HOLD_MS);
    const r = await withWake((onWait) => outcome(() => acquireLock(path, { waitMs: WAIT_MS, pollMs: POLL_MS, onWait })));
    expect(!r.acquired && r.ms >= WAIT_MS * 0.8 && r.error!.message.includes(`pid ${holder.pid}`),
      { acquired: r.acquired, ms: Math.round(r.ms), budget: WAIT_MS, error: r.error?.message.slice(0, 160) });
  });
  await check("acquireLockAsync after a wake reaches a stale lock once its live reclaimer finishes", async () => {
    const path = join(root, "reclaim.lock");
    staleLock(path);
    const reclaimer = await liveHolder(`${path}.reclaim`, SHORT_HOLD_MS);
    const r = await withWake((onWait) => outcome(() => acquireLockAsync(path, { waitMs: WAIT_MS, pollMs: POLL_MS, onWait })));
    await reclaimer.done;
    expect(r.acquired, { error: r.error?.message.slice(0, 160), ms: Math.round(r.ms) });
  });

  await check("control: with no wake acquireLockAsync refuses a held lock after its budget", async () => {
    const path = join(root, "async-control.lock");
    const holder = await liveHolder(path, LONG_HOLD_MS);
    const r = await outcome(() => acquireLockAsync(path, { waitMs: WAIT_MS, pollMs: POLL_MS }));
    expect(!r.acquired && r.ms >= WAIT_MS * 0.8 && r.ms < WAIT_MS * 5 && r.error!.message.includes(`pid ${holder.pid}`),
      { acquired: r.acquired, ms: Math.round(r.ms), error: r.error?.message.slice(0, 160) });
  });
  await check("control: with no wake acquireLock refuses a held lock after its budget", async () => {
    const path = join(root, "sync-control.lock");
    const holder = await liveHolder(path, LONG_HOLD_MS);
    const r = await outcome(() => acquireLock(path, { waitMs: WAIT_MS, pollMs: POLL_MS }));
    expect(!r.acquired && r.ms >= WAIT_MS * 0.8 && r.ms < WAIT_MS * 5 && r.error!.message.includes(`pid ${holder.pid}`),
      { acquired: r.acquired, ms: Math.round(r.ms), error: r.error?.message.slice(0, 160) });
  });
} finally {
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  rmSync(root, { recursive: true, force: true });
}

console.log(`\nadvisory-lock-wake.smoke: ${passed} passed, ${failed} failed`);
emitSentinel({ passed, failed });
if (failed > 0 || passed !== 11) process.exitCode = 1;
