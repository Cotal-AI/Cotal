/**
 * A canonical lock or reclaim sentinel name can be occupied by a symbolic link even when reading
 * through that link reports ENOENT. Acquirers must refuse either dangling link without changing the
 * read-side probes or following the link.
 * Every acquisition runs in a child with a hard deadline so a regression cannot hang this suite.
 *
 * Run: pnpm smoke:advisory-lock-link
 */
import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emitSentinel } from "@cotal-ai/smoke-kit";

// The shipped build, as an embedder loads it.
const { acquireLock, inspectLock, liveLockOwnerPid, lockIsActive } = await import("../dist/advisory-lock.js");

let passed = 0, failed = 0;
async function check(name: string, run: () => Promise<void> | void): Promise<void> {
  try { await run(); passed++; console.log(`  ✓ ${name}`); }
  catch (error) { failed++; console.error(`  ✗ FAIL: ${name}: ${error instanceof Error ? error.message : String(error)}`); }
}
function expect(condition: boolean, detail: unknown): void {
  if (!condition) throw new Error(typeof detail === "string" ? detail : JSON.stringify(detail));
}

const WAIT_MS = 2_000;
const REFUSAL_MS = 1_000;
const CHILD_LIMIT_MS = 5_000;
const root = mkdtempSync(join(tmpdir(), "cotal-lock-link-"));
const dist = new URL("../dist/advisory-lock.js", import.meta.url).href;

type ChildOutcome = {
  readonly kind: "acquired" | "error";
  readonly elapsedMs: number;
  readonly error?: string;
  readonly state?: string;
  readonly after?: string;
};

function acquirer(path: string, mode: "sync" | "async", waitMs = WAIT_MS): string {
  return `
    const { acquireLock, acquireLockAsync, inspectLock } = await import(${JSON.stringify(dist)});
    const path = ${JSON.stringify(path)};
    const started = performance.now();
    try {
      const held = ${mode === "sync" ? "acquireLock(path, { waitMs: " + waitMs + ", pollMs: 100 })" : "await acquireLockAsync(path, { waitMs: " + waitMs + ", pollMs: 100 })"};
      const state = inspectLock(path).state;
      held.release();
      process.stdout.write(JSON.stringify({ kind: "acquired", elapsedMs: performance.now() - started, state, after: inspectLock(path).state }));
    } catch (error) {
      process.stdout.write(JSON.stringify({ kind: "error", elapsedMs: performance.now() - started, error: error instanceof Error ? error.message : String(error) }));
    }
  `;
}

async function runChild(source: string): Promise<ChildOutcome> {
  const child = spawn(process.execPath, ["--input-type=module", "-e", source], { stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "", timedOut = false;
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, CHILD_LIMIT_MS);
  const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  clearTimeout(timer);
  if (timedOut) throw new Error(`child exceeded ${CHILD_LIMIT_MS}ms`);
  if (result.code !== 0) throw new Error(`child exited ${result.code ?? result.signal}: ${stderr.trim()}`);
  try { return JSON.parse(stdout) as ChildOutcome; }
  catch { throw new Error(`child returned invalid output: ${JSON.stringify(stdout)}`); }
}

function dangling(path: string): string {
  const target = `${path}.missing`;
  symlinkSync(target, path, "file");
  return target;
}

function staleLock(path: string): void {
  writeFileSync(path, `${JSON.stringify({ pid: 0, nonce: "stale", ts: Date.now() })}\n`);
}

function expectedRefusal(path: string): string {
  return `advisory lock path ${path} is a symbolic link with an unreadable target - remove the stray link there and retry`;
}

try {
  await check("control: a plain path is acquired and released", async () => {
    const path = join(root, "control.lock");
    const outcome = await runChild(acquirer(path, "sync"));
    expect(outcome.kind === "acquired" && outcome.state === "active" && outcome.after === "absent", outcome);
    expect(!existsSync(path), "released lock still exists");
  });

  await check("acquireLock refuses a dangling symbolic link immediately and preserves it", async () => {
    const path = join(root, "sync.lock");
    const target = dangling(path);
    const outcome = await runChild(acquirer(path, "sync"));
    expect(outcome.kind === "error" && outcome.error === expectedRefusal(path) && outcome.elapsedMs < REFUSAL_MS, outcome);
    expect(lstatSync(path).isSymbolicLink() && !existsSync(target), { link: lstatSync(path).isSymbolicLink(), target: existsSync(target) });
  });

  await check("acquireLockAsync refuses a dangling symbolic link immediately and preserves it", async () => {
    const path = join(root, "async.lock");
    const target = dangling(path);
    const outcome = await runChild(acquirer(path, "async"));
    expect(outcome.kind === "error" && outcome.error === expectedRefusal(path) && outcome.elapsedMs < REFUSAL_MS, outcome);
    expect(lstatSync(path).isSymbolicLink() && !existsSync(target), { link: lstatSync(path).isSymbolicLink(), target: existsSync(target) });
  });

  await check("acquireLock refuses a dangling reclaim symbolic link immediately and preserves it", async () => {
    const path = join(root, "sync-reclaim.lock");
    const sentinel = `${path}.reclaim`;
    staleLock(path);
    const target = dangling(sentinel);
    const outcome = await runChild(acquirer(path, "sync"));
    expect(outcome.kind === "error" && outcome.error === expectedRefusal(sentinel) && outcome.elapsedMs < REFUSAL_MS, outcome);
    expect(lstatSync(sentinel).isSymbolicLink() && !existsSync(target), { link: lstatSync(sentinel).isSymbolicLink(), target: existsSync(target) });
  });

  await check("acquireLockAsync refuses a dangling reclaim symbolic link immediately and preserves it", async () => {
    const path = join(root, "async-reclaim.lock");
    const sentinel = `${path}.reclaim`;
    staleLock(path);
    const target = dangling(sentinel);
    const outcome = await runChild(acquirer(path, "async"));
    expect(outcome.kind === "error" && outcome.error === expectedRefusal(sentinel) && outcome.elapsedMs < REFUSAL_MS, outcome);
    expect(lstatSync(sentinel).isSymbolicLink() && !existsSync(target), { link: lstatSync(sentinel).isSymbolicLink(), target: existsSync(target) });
  });

  await check("a symbolic link to a live lock remains ordinary contention", async () => {
    const target = join(root, "held-target.lock");
    const path = join(root, "held-link.lock");
    const held = acquireLock(target, { waitMs: 0 });
    symlinkSync(target, path, "file");
    try {
      const outcome = await runChild(acquirer(path, "sync"));
      const expected = `a lock is held by a live process (pid ${process.pid}) and did not release within 2s - retry, or if it is wedged, remove ${path}`;
      expect(outcome.kind === "error" && outcome.error === expected && outcome.elapsedMs >= WAIT_MS * 0.75, outcome);
      expect(lstatSync(path).isSymbolicLink() && inspectLock(target).state === "active", outcome);
    } finally {
      held.release();
    }
  });

  await check("read-side probes keep a dangling symbolic link absent and inactive", () => {
    const path = join(root, "probe.lock");
    dangling(path);
    expect(inspectLock(path).state === "absent", inspectLock(path));
    expect(lockIsActive(path) === false, lockIsActive(path));
    expect(liveLockOwnerPid(path) === undefined, liveLockOwnerPid(path));
  });
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log(`\nadvisory-lock-link.smoke: ${passed} passed, ${failed} failed`);
emitSentinel({ passed, failed });
if (failed > 0 || passed !== 7) process.exitCode = 1;
