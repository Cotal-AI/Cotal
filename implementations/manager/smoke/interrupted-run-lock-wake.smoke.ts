/**
 * The lock around the Manager's note of runs to recover after a restart holds while its holder lives,
 * even when the wall clock jumps. A waiter judged the holder gone by the age of the lock file on the
 * wall clock, so after the computer slept (or the clock stepped forward) it deleted the lock of a holder
 * that was still rewriting the note, took the lock itself, and one of the two rewrites was lost.
 *
 * The holder is this suite run again as a child in `hold` mode: it calls updateInterruptedRunRecovery,
 * and inside its change it reports on stdout that it holds the lock, blocks for HOLD_MS, then reports
 * whether the lock file still holds its own record before it returns its rows. The waiter is this
 * process calling updateInterruptedRunRecovery on the same directory. The jump is made two ways, with
 * no machine sleep: the lock file's time is set 60 s back (what a forward clock step looks like to a
 * waiter), or this process's Date.now reads 900 s later once the waiter has set out.
 *
 *  1-3. Lock file aged: the live holder keeps its lock to the end of its rewrite; the waiter's rewrite
 *       starts from the holder's; both rows survive.
 *  4-6. Waiter's clock jumps: the same three, and the waiter is not refused.
 *  7.   A lock left by a holder that has exited, aged, is still taken over at once.
 *  8.   Control: no jump; the waiter waits for the holder and both rows survive.
 *
 * Run: pnpm smoke:interrupted-run-lock-wake
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createSuite } from "@cotal-ai/smoke-kit";
import { readInterruptedRunRecovery, updateInterruptedRunRecovery, type InterruptedRunRecovery, type InterruptedRunRecoveryRead } from "../src/interrupted-run-recovery.js";

const LOCK = "interrupted-run-recovery.lock";
const note = (runId: string): InterruptedRunRecovery =>
  ({ runId, timeout: "30s", holder: "holder", epoch: 1, fencingToken: 1, until: Date.now() + 30 * 60_000 });

if (process.argv[2] === "hold") {
  const dir = process.argv[3]!;
  const holdMs = Number(process.argv[4]);
  await updateInterruptedRunRecovery(dir, (read) => {
    const mine = readFileSync(join(dir, LOCK), "utf8");
    writeSync(1, "holding\n");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, holdMs);
    let still = "";
    try { still = readFileSync(join(dir, LOCK), "utf8"); } catch { /* deleted */ }
    writeSync(1, `${JSON.stringify({ stillMine: still === mine })}\n`);
    return [...read.notes, note("from-holder")];
  });
  process.exit(0);
}

const self = fileURLToPath(import.meta.url);
const repo = fileURLToPath(new URL("../../..", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "run-lock-wake-"));
const { check, finish } = createSuite();
const HOLD_MS = 2_000;

/** A child holding the lock inside its rewrite for `holdMs`. Resolves once it holds it. */
async function holder(dir: string, holdMs: number): Promise<{ done: Promise<{ stillMine: boolean | undefined; code: number | null; stderr: string }> }> {
  const child = spawn(process.execPath, ["--import", "tsx", self, "hold", dir, String(holdMs)], { cwd: repo, stdio: ["ignore", "pipe", "pipe"] });
  let out = "", stderr = "";
  child.stderr.on("data", (b: Buffer) => { stderr += b.toString(); });
  const done = new Promise<{ stillMine: boolean | undefined; code: number | null; stderr: string }>((resolve) => child.once("close", (code) => {
    const line = out.split("\n").find((l) => l.startsWith("{"));
    resolve({ stillMine: line === undefined ? undefined : (JSON.parse(line) as { stillMine: boolean }).stillMine, code, stderr });
  }));
  await new Promise<void>((resolve, reject) => {
    child.stdout.on("data", (b: Buffer) => { out += b.toString(); if (out.includes("holding\n")) resolve(); });
    child.once("close", (code) => reject(new Error(`holder exited ${code} before holding: ${stderr}`)));
  });
  return { done };
}

/** This process's rewrite: it records what it read and adds its own row. */
async function waiter(dir: string): Promise<{ read?: InterruptedRunRecoveryRead; error?: Error }> {
  let seen: InterruptedRunRecoveryRead | undefined;
  try {
    await updateInterruptedRunRecovery(dir, (read) => { seen = read; return [...read.notes, note("from-waiter")]; });
    return { read: seen };
  } catch (e) {
    return { read: seen, error: e as Error };
  }
}

/** This process's clock reads 900 s later from its third Date.now read on, as when the computer slept
 *  after the waiter set out and before it next looked at the lock; restored after `run`. */
async function withJump<T>(run: () => Promise<T>): Promise<T> {
  const real = Date.now;
  let reads = 0;
  Date.now = () => real.call(Date) + (++reads >= 3 ? 900_000 : 0);
  try { return await run(); } finally { Date.now = real; }
}

const rows = (dir: string) => readInterruptedRunRecovery(dir).notes.map((n) => n.runId).sort();
const sawHolder = (r: { read?: InterruptedRunRecoveryRead }) => r.read?.notes.some((n) => n.runId === "from-holder") === true;

try {
  {
    const dir = join(root, "aged");
    mkdirSync(dir, { recursive: true });
    const h = await holder(dir, HOLD_MS);
    const past = new Date(Date.now() - 60_000);
    utimesSync(join(dir, LOCK), past, past);
    const w = await waiter(dir);
    const held = await h.done;
    check("aged lock file: the live holder keeps its lock to the end of its rewrite", held.stillMine === true, { stillMine: held.stillMine, stderr: held.stderr.slice(-300) });
    check("aged lock file: the waiter's rewrite starts from the holder's", w.error === undefined && sawHolder(w), { error: w.error?.message, read: w.read?.notes.map((n) => n.runId) });
    check("aged lock file: both rows survive", JSON.stringify(rows(dir)) === JSON.stringify(["from-holder", "from-waiter"]), rows(dir));
  }
  {
    const dir = join(root, "jump");
    mkdirSync(dir, { recursive: true });
    const h = await holder(dir, HOLD_MS);
    const w = await withJump(() => waiter(dir));
    const held = await h.done;
    check("waiter's clock jumps: the live holder keeps its lock to the end of its rewrite", held.stillMine === true, { stillMine: held.stillMine, stderr: held.stderr.slice(-300) });
    check("waiter's clock jumps: the waiter is not refused, and its rewrite starts from the holder's", w.error === undefined && sawHolder(w), { error: w.error?.message, read: w.read?.notes.map((n) => n.runId) });
    check("waiter's clock jumps: both rows survive", JSON.stringify(rows(dir)) === JSON.stringify(["from-holder", "from-waiter"]), rows(dir));
  }
  {
    const dir = join(root, "dead");
    mkdirSync(dir, { recursive: true });
    const gone = spawnSync(process.execPath, ["-e", ""]).pid;
    writeFileSync(join(dir, LOCK), `${gone}.${Date.now()}.dead`);
    const past = new Date(Date.now() - 60_000);
    utimesSync(join(dir, LOCK), past, past);
    const started = performance.now();
    const w = await waiter(dir);
    const ms = performance.now() - started;
    check("a lock left by a holder that has exited is taken over at once", w.error === undefined && ms < 1_000 && JSON.stringify(rows(dir)) === JSON.stringify(["from-waiter"]),
      { error: w.error?.message, ms: Math.round(ms), rows: rows(dir) });
  }
  {
    const dir = join(root, "control");
    mkdirSync(dir, { recursive: true });
    const h = await holder(dir, 300);
    const w = await waiter(dir);
    const held = await h.done;
    check("control: with no jump the waiter waits for the holder and both rows survive",
      held.stillMine === true && w.error === undefined && sawHolder(w) && JSON.stringify(rows(dir)) === JSON.stringify(["from-holder", "from-waiter"]),
      { stillMine: held.stillMine, error: w.error?.message, rows: rows(dir) });
  }
} finally {
  rmSync(root, { recursive: true, force: true });
  finish();
}
