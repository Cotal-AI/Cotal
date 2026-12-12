/**
 * A time limit that counts only the time its process ran. A computer that sleeps, or a process stopped with SIGSTOP, moves the
 * clock without the process running; on macOS a Node timer keeps counting through a system sleep, so a plain setTimeout limit
 * comes due the moment the computer wakes. `runningTimer` runs its limit in short slices and charges each with `sleepCharge`, so
 * such a pause costs at most one slice and its grace.
 *
 * The clock is node:test's mock timers: a pause is the mocked clock set forward while no timer ran. Nothing waits in real time.
 *
 *  1. Control: awake, the limit comes due when its whole length has run, not before.
 *  2. A 90 s pause in a 60 s limit does not bring it due; the limit comes due once the rest of it has run. Only this cell tells
 *     the limit from a plain timer.
 *  3. Control: refresh() starts the limit again from nothing.
 *  4. Control: clear() ends it: it never comes due.
 *  5. A limit that is not a finite number (Infinity, NaN) is refused with a RangeError, before anything is armed.
 *
 * Run: pnpm smoke:running-timer
 */
import { mock } from "node:test";
import { emitSentinel } from "@cotal-ai/smoke-kit";

type RunningTimer = { refresh(): void; clear(): void };
type Factory = (limitMs: number, onExpire: () => void) => RunningTimer;
const loaded = await import("../dist/wait-budget.js" as string).catch((e: unknown) => e as Error);
const runningTimer = loaded instanceof Error ? undefined : (loaded as { runningTimer?: Factory }).runningTimer;

let passed = 0, failed = 0;
function check(name: string, run: () => void): void {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  try { run(); passed++; console.log(`  ✓ ${name}`); }
  catch (error) { failed++; console.error(`  ✗ FAIL: ${name}`, error instanceof Error ? error.message : error); }
  finally { mock.timers.reset(); }
}
function expect(cond: boolean, detail: unknown): void {
  if (!cond) throw new Error(JSON.stringify(detail));
}
/** Start a 60 s limit and return how many times it came due so far. */
function limit(): { timer: RunningTimer; due: () => number } {
  if (!runningTimer) throw new Error(`@cotal-ai/core has no runningTimer: ${loaded instanceof Error ? loaded.message.split("\n")[0] : "not exported"}`);
  let count = 0;
  return { timer: runningTimer(60_000, () => { count++; }), due: () => count };
}
/** Let `seconds` of running time pass, one second at a time, as an awake process sees it. */
function run(seconds: number): void {
  for (let i = 0; i < seconds; i++) mock.timers.tick(1000);
}

check("control: awake, a 60 s limit comes due once its whole length has run, and not before", () => {
  const { due } = limit();
  run(59);
  const before = due();
  run(1);
  expect(before === 0 && due() === 1, { at59: before, at60: due() });
});
check("a 90 s pause in a 60 s limit does not bring it due; it comes due once the rest of it has run", () => {
  const { due } = limit();
  run(10);
  mock.timers.setTime(Date.now() + 90_000);
  const afterPause = due();
  run(45);
  const short = due();
  run(5);
  expect(afterPause === 0 && short === 0 && due() === 1, { afterPause, after55: short, after60: due() });
});
check("control: refresh() starts the limit again from nothing", () => {
  const { timer, due } = limit();
  run(40);
  timer.refresh();
  run(59);
  const before = due();
  run(1);
  expect(before === 0 && due() === 1, { at99: before, at100: due() });
});
check("control: clear() ends the limit: it never comes due", () => {
  const { timer, due } = limit();
  run(30);
  timer.clear();
  run(60);
  expect(due() === 0, { due: due() });
});
check("a limit that is not a finite number is refused", () => {
  if (!runningTimer) throw new Error("@cotal-ai/core has no runningTimer");
  const outcomes = [Infinity, NaN].map(limitMs => {
    let timer: RunningTimer | undefined;
    try {
      timer = runningTimer(limitMs, () => {});
      return { limitMs: String(limitMs), refused: "no" };
    } catch (error) {
      return { limitMs: String(limitMs), refused: error instanceof RangeError ? "RangeError" : String(error) };
    } finally { timer?.clear(); }
  });
  expect(outcomes.every(outcome => outcome.refused === "RangeError"), outcomes);
});

console.log(`\nrunning-timer.smoke: ${passed} passed, ${failed} failed`);
emitSentinel({ passed, failed });
if (failed > 0 || passed !== 5) process.exitCode = 1;
