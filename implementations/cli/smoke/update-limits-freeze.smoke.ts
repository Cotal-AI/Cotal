/**
 * The update's own time limits count only the time the update ran. When the computer sleeps, or every process is stopped with
 * SIGSTOP, the clock moves while nothing runs; on macOS a Node timer keeps counting through a system sleep, so a plain setTimeout
 * limit comes due the moment the computer wakes, and the update refuses a step that was never slow. The limits covered here: each
 * npm call of the release archive check (60 s for metadata, 10 minutes for a group of archives), and the staging install's idle
 * limit (50 s). A staging install that keeps writing has no other limit. Five minutes as a whole apply only when its folders
 * can't be watched.
 *
 * The clock is node:test's mock timers: a pause is the mocked clock set forward while no timer ran. The release check runs the real
 * checkReleaseArchives with an npm whose answer the cell holds; staging runs the real runGlobalProcess against a child that waits
 * for the cell to release it. The awake controls keep each limit as it was: a call that is awake and silent still runs out.
 *
 * Run: pnpm smoke:update-limits-freeze
 */
import "./update-isolation.js";
import { mock } from "node:test";
import fs, { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, type FSWatcher } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emitSentinel } from "@cotal-ai/smoke-kit";
import { checkReleaseArchives } from "../src/commands/update-release.js";
import { runGlobalProcess, type CommandResult } from "../src/commands/update-process.js";
import type { UpdateRuntime } from "../src/commands/update.js";

const VERSION = "9.9.9";
let passed = 0, failed = 0;
async function check(name: string, run: () => Promise<void>): Promise<void> {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  try { await run(); passed++; console.log(`  ✓ ${name}`); }
  catch (error) { failed++; console.error(`  ✗ FAIL: ${name}`, error instanceof Error ? error.message : error); }
  finally { mock.timers.reset(); }
}
function expect(cond: boolean, detail: unknown): void {
  if (!cond) throw new Error(JSON.stringify(detail));
}
const yieldOnce = () => new Promise<void>(resolve => setImmediate(resolve));
/** Wait, in real time and without moving the mocked clock, for `test` to hold. */
async function until(test: () => boolean, label: string): Promise<void> {
  for (const end = performance.now() + 10_000; !test();) {
    if (performance.now() > end) throw new Error(`timed out waiting for ${label}`);
    await yieldOnce();
  }
}
/** The computer sleeps for `ms`: the clock moves forward with no timer run in between. Then it wakes and runs for one second, so
 *  every timer that came due in the pause fires before anything answers. */
async function pause(ms: number): Promise<void> {
  mock.timers.setTime(Date.now() + ms);
  await run(1);
}
/** Let `seconds` of running time pass, a second at a time, letting the update's own work run between them. */
async function run(seconds: number, done?: () => boolean): Promise<void> {
  for (let i = 0; i < seconds && !done?.(); i++) { mock.timers.tick(1000); await yieldOnce(); }
}
/** Let a settling promise finish. The mocked clock moves at the pace of the real one, in 25 ms steps, so the process-group stop's
 *  own short waits run and the limits see only the time that really passed. */
async function settle<T>(work: Promise<T>): Promise<T> {
  let done = false;
  work.then(() => { done = true; }, () => { done = true; });
  for (const end = performance.now() + 15_000; !done;) {
    if (performance.now() > end) throw new Error("the staging call did not settle within 15 s");
    const step = performance.now() + 25;
    while (performance.now() < step && !done) await yieldOnce();
    mock.timers.tick(25);
    await yieldOnce();
  }
  return work;
}
type Outcome = { ok: true } | { ok: false; error: Error };
const outcomeOf = (work: Promise<unknown>): Promise<Outcome> => work.then(() => ({ ok: true as const }), (error: Error) => ({ ok: false as const, error }));

/** A release of one package, `cotal-ai`, whose npm calls each wait for the cell to answer them. */
function heldNpm() {
  const waiting: { kind: "view" | "cache"; answer: (result: CommandResult) => void }[] = [];
  const rt = {
    npmAsync: (args: string[], _cache?: string, _forward?: boolean, stop?: AbortSignal) => new Promise<CommandResult>(resolve => {
      stop?.addEventListener("abort", () => resolve({ status: null, stdout: "", stderr: "", stopped: true }), { once: true });
      waiting.push({ kind: args[0] === "view" ? "view" : "cache", answer: resolve });
    }),
  } as unknown as UpdateRuntime;
  const answer = (kind: "view" | "cache") => {
    const call = waiting.find(entry => entry.kind === kind);
    if (!call) return;
    waiting.splice(waiting.indexOf(call), 1);
    call.answer({ status: 0, stdout: kind === "view"
      ? JSON.stringify({ name: "cotal-ai", version: VERSION, dist: { tarball: "http://registry.invalid/cotal-ai.tgz", integrity: "sha512-AA==" } })
      : "[]", stderr: "" });
  };
  return { rt, waiting, answer };
}

if (process.platform === "win32") {
  console.log("  - skipped on win32: the release check's limits and the staging limits apply on Linux and macOS only");
} else {
  await check("a 90 s pause during a 60 s metadata read does not refuse the release check; npm's answer after the wake is used", async () => {
    const npm = heldNpm();
    let settled: Outcome | undefined;
    void outcomeOf(checkReleaseArchives(VERSION, npm.rt, false)).then(outcome => { settled = outcome; });
    await until(() => npm.waiting.some(call => call.kind === "view"), "the metadata read");
    await run(10);
    await pause(90_000);
    npm.answer("view");
    await until(() => settled !== undefined || npm.waiting.some(call => call.kind === "cache"), "the archive request");
    npm.answer("cache");
    await until(() => settled !== undefined, "the check");
    expect(settled!.ok, settled!.ok ? undefined : settled!.error.message);
  });
  await check("a 15-minute pause during a 10-minute archive download does not refuse the release check", async () => {
    const npm = heldNpm();
    let settled: Outcome | undefined;
    void outcomeOf(checkReleaseArchives(VERSION, npm.rt, false)).then(outcome => { settled = outcome; });
    await until(() => npm.waiting.some(call => call.kind === "view"), "the metadata read");
    npm.answer("view");
    await until(() => npm.waiting.some(call => call.kind === "cache"), "the archive request");
    await run(60);
    await pause(900_000);
    npm.answer("cache");
    await until(() => settled !== undefined, "the check");
    expect(settled!.ok, settled!.ok ? undefined : settled!.error.message);
  });
  await check("control: awake, a metadata read that never answers still refuses after 1 minute, in the same words", async () => {
    const npm = heldNpm();
    let settled: Outcome | undefined;
    void outcomeOf(checkReleaseArchives(VERSION, npm.rt, false)).then(outcome => { settled = outcome; });
    await until(() => npm.waiting.some(call => call.kind === "view"), "the metadata read");
    await run(59, () => settled !== undefined);
    const early = settled;
    await run(2, () => settled !== undefined);
    await until(() => settled !== undefined, "the refusal");
    expect(early === undefined && settled?.ok === false &&
      settled.error.message === `npm was still reading metadata for cotal-ai@${VERSION} after 1 minute, so the release check was stopped`,
    { early: early ?? null, message: settled && !settled.ok ? settled.error.message : settled });
  });

  const root = mkdtempSync(join(tmpdir(), "cotal-limits-freeze-"));
  try {
    /** The real staging child path, with a child that says it started, waits for `release` and then exits 0. It writes nothing to
     *  the staging copy. The limits are armed when the child is let start, so they run once it has said so. */
    const stage = async (name: string) => {
      const dir = mkdtempSync(join(root, `${name}-`)), release = join(dir, "release"), started = join(dir, "started");
      const staging = join(dir, "staging"), globalRoot = join(dir, "global");
      mkdirSync(staging);
      const script = `const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(started)}, ""); while (!fs.existsSync(${JSON.stringify(release)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);`;
      const result = outcomeOf(runGlobalProcess(globalRoot, "install", process.execPath, ["-e", script], process.env, false, false, staging).then(r => {
        if (r.status !== 0) throw new Error(`staging child ended with ${JSON.stringify({ status: r.status, signal: r.signal, error: r.error })}`);
      }));
      await until(() => existsSync(started), "the staging child");
      return { result, staging, release: () => writeFileSync(release, "1") };
    };
    await check("a 400 s pause during staging, past its idle limit, does not stop the staging install", async () => {
      const staged = await stage("pause");
      try {
        await run(5);
        await pause(400_000);
        staged.release();
        const settled = await settle(staged.result);
        expect(settled.ok, settled.ok ? undefined : settled.error.message);
      } finally { staged.release(); }
    });
    await check("a staging install that keeps writing for 400 s is not stopped", async () => {
      const staged = await stage("slow");
      try {
        for (let i = 0; i < 10; i++) {
          await run(40);
          writeFileSync(join(staged.staging, `file-${i}`), "x");
          for (const end = performance.now() + 250; performance.now() < end;) await yieldOnce();
        }
        staged.release();
        const settled = await settle(staged.result);
        expect(settled.ok, settled.ok ? undefined : settled.error.message);
      } finally { staged.release(); }
    });
    await check("a staging install whose folders can't be watched any more gets five minutes from then, and no idle limit", async () => {
      const made: FSWatcher[] = [], watch = fs.watch;
      // A recursive watch on Linux makes plain ones of its own, so only the two that the staging asked for count.
      fs.watch = ((...args: Parameters<typeof watch>) => {
        const watcher = watch(...args), options = args[1] as { recursive?: boolean } | undefined;
        if (options?.recursive) made.push(watcher);
        return watcher;
      }) as typeof watch;
      syncBuiltinESMExports();
      const staged = await stage("unwatched");
      try {
        expect(made.length === 2, { watched: made.length });
        await run(40);
        made[0]!.emit("error", new Error("synthetic watch failure"));
        let ended = false;
        void staged.result.then(() => { ended = true; });
        await run(290);
        const early = ended;
        await run(10);
        const settled = await settle(staged.result);
        expect(!early && !settled.ok && settled.error.message === "Package staging reached its time limit", { early, settled: settled.ok ? "finished" : settled.error.message });
      } finally { staged.release(); fs.watch = watch; syncBuiltinESMExports(); }
    });
    await check("control: awake, a staging install that writes nothing for 50 s is still stopped as reaching its time limit", async () => {
      const staged = await stage("idle");
      try {
        await run(51);
        const settled = await settle(staged.result);
        expect(!settled.ok && settled.error.message === "Package staging reached its time limit", settled.ok ? "finished" : settled.error.message);
      } finally { staged.release(); }
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
}

console.log(`\nupdate-limits-freeze.smoke: ${passed} passed, ${failed} failed`);
emitSentinel({ passed, failed });
if (failed > 0 || (process.platform !== "win32" && passed !== 7)) process.exitCode = 1;
