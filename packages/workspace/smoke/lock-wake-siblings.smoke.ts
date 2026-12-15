/**
 * The installation and extension waits survive the computer sleeping. Each of these loops kept its own
 * wall-clock deadline beside the core lock wait, so a clock that jumped while the computer slept spent
 * the whole wait at once: the next check after the wake refused while the other process was still
 * finishing, which is how an update or `cotal ext` gives up after a lid was closed.
 *
 * The jump is injected: `Date.now` reads 900 s later from 150 ms after the waiter starts, while its
 * pauses are real. The other process is a child that holds its lock for a fixed time on its own clock.
 *
 *  1. waitForUpdateClosure (sync) reaches an installation lock released after the wake.
 *  2. claimUpdateClosureAccessAsync reaches an installation lock released after the wake.
 *  2b. The same for a local launch's claim, which shares the hold under the launch policy once taken.
 *  3. claimExtensionMutationLockAsync: the pass lock is released first, after the wake; the writer lock
 *     is released later, and the wait for it still has the budget the pass did not use.
 *  4. claimGlobalNpmUpdateLock waits out a live update child that exits after the wake.
 *  5. Control: with no wake, claimUpdateClosureAccessAsync still waits for the holder and acquires.
 *
 * Run: pnpm smoke:lock-wake-siblings
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { emitSentinel } from "@cotal-ai/smoke-kit";

const home = mkdtempSync(join(tmpdir(), "cotal-wake-siblings-"));
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
process.env.COTAL_HOME = join(home, "cotal");
process.env.XDG_CONFIG_HOME = join(home, "xdg");
mkdirSync(process.env.COTAL_HOME, { recursive: true });
mkdirSync(process.env.XDG_CONFIG_HOME, { recursive: true });

const { waitForUpdateClosure, claimUpdateClosureAccessAsync } = await import("../src/update-closure.js");
const { claimExtensionMutationLockAsync, claimGlobalNpmUpdateLock } = await import("../src/extension-mutation.js");
const { extensionMutationLockPath } = await import("../src/extensions.js");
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

/** A child that takes each lock at once and releases it after its own hold, then exits. */
async function holder(locks: Array<{ path: string; holdMs: number }>): Promise<{ pid: number; done: Promise<void> }> {
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    const { acquireLock } = await import(${JSON.stringify(core)});
    const locks = ${JSON.stringify(locks)};
    const held = locks.map((l) => acquireLock(l.path, { waitMs: 0, label: "fixture holder" }));
    process.stdout.write("held\\n");
    locks.forEach((l, i) => setTimeout(() => held[i].release(), l.holdMs));
    setTimeout(() => process.exit(0), Math.max(...locks.map((l) => l.holdMs)) + 20);
  `], { stdio: ["ignore", "pipe", "inherit"] });
  children.push(child);
  await new Promise<void>((resolve, reject) => {
    child.stdout!.once("data", () => resolve());
    child.once("exit", (code) => reject(new Error(`holder exited ${code} before holding`)));
  });
  return { pid: child.pid as number, done: new Promise<void>((resolve) => child.once("exit", () => resolve())) };
}

/** Date.now reads 900 s later from JUMP_AFTER_MS after `run` starts, as when the computer slept. */
async function withWake<T>(run: () => Promise<T> | T): Promise<T> {
  const real = Date.now;
  const from = performance.now();
  Date.now = () => real.call(Date) + (performance.now() - from >= JUMP_AFTER_MS ? JUMP_MS : 0);
  try { return await run(); }
  finally { Date.now = real; }
}

async function outcome<T>(run: () => Promise<T> | T): Promise<{ ok: boolean; value?: T; error?: Error; ms: number }> {
  const started = performance.now();
  try { return { ok: true, value: await run(), ms: performance.now() - started }; }
  catch (e) { return { ok: false, error: e as Error, ms: performance.now() - started }; }
}
const shown = (r: { ok: boolean; error?: Error; ms: number }) => ({ ok: r.ok, ms: Math.round(r.ms), error: r.error?.message.slice(0, 200) });

const closureLock = join(process.env.COTAL_HOME!, ".update-closure.lock");

try {
  await check("waitForUpdateClosure reaches an installation lock released after the wake", async () => {
    const h = await holder([{ path: closureLock, holdMs: 1_000 }]);
    const r = await withWake(() => outcome(() => waitForUpdateClosure()));
    await h.done;
    expect(r.ok, shown(r));
  });

  await check("claimUpdateClosureAccessAsync reaches an installation lock released after the wake", async () => {
    const h = await holder([{ path: closureLock, holdMs: 1_000 }]);
    const r = await withWake(() => outcome(() => claimUpdateClosureAccessAsync()));
    r.value?.();
    await h.done;
    expect(r.ok, shown(r));
  });

  await check("a local-launch closure claim waits behind a holder across a wake", async () => {
    const h = await holder([{ path: closureLock, holdMs: 1_000 }]);
    const r = await withWake(() => outcome(() => claimUpdateClosureAccessAsync(true)));
    r.value?.();
    await h.done;
    expect(r.ok, shown(r));
  });

  await check("claimExtensionMutationLockAsync keeps the budget the pass did not use for the writer after a wake", async () => {
    const writer = extensionMutationLockPath();
    mkdirSync(join(writer, ".."), { recursive: true });
    const h = await holder([{ path: `${writer}.update`, holdMs: 800 }, { path: writer, holdMs: 1_600 }]);
    const r = await withWake(() => outcome(() => claimExtensionMutationLockAsync({ waitMs: 10_000 })));
    r.value?.();
    await h.done;
    expect(r.ok, shown(r));
  });

  await check("claimGlobalNpmUpdateLock waits out a live update child that exits after the wake", async () => {
    if (process.platform === "win32") return;
    const root = realpathSync(mkdtempSync(join(home, "npm-root-")));
    // The child is the shell's background job, so it is not this process's own child: it is reaped when
    // it exits even while this process blocks in a synchronous wait.
    const started = spawnSync("sh", ["-c", `"${process.execPath}" -e "setTimeout(() => {}, 1500)" >/dev/null 2>&1 & echo $!`], { encoding: "utf8" });
    const pid = Number(started.stdout.trim());
    expect(Number.isInteger(pid) && pid > 0, started.stdout);
    writeFileSync(join(root, ".cotal-update-child"), JSON.stringify({
      phase: "live", owner: process.pid, pid, intermediary: false, nonce: randomBytes(12).toString("hex"),
    }));
    const r = await withWake(() => outcome(() => claimGlobalNpmUpdateLock(root, { waitMs: 10_000 })));
    r.value?.();
    expect(r.ok, shown(r));
  });

  await check("control: with no wake claimUpdateClosureAccessAsync waits for the holder and acquires", async () => {
    const h = await holder([{ path: closureLock, holdMs: 600 }]);
    const r = await outcome(() => claimUpdateClosureAccessAsync());
    r.value?.();
    await h.done;
    expect(r.ok && r.ms >= 400, shown(r));
  });
} finally {
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  rmSync(home, { recursive: true, force: true });
}

console.log(`\nlock-wake-siblings.smoke: ${passed} passed, ${failed} failed`);
emitSentinel({ passed, failed });
if (failed > 0 || passed !== 6) process.exitCode = 1;
