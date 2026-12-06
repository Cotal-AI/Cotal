import { readFileSync } from "node:fs";
import { join } from "node:path";
import { mkSecretDir, writeSecretFileAtomic } from "@cotal-ai/core";
import { homeCotalDir } from "./cotal-home.js";
import { UPDATE_HOUR_MS } from "./update-check.js";

/** The only step names a timing record can hold. */
export const UPDATE_STEPS = ["latest", "archives", "closure", "stage-install", "stage-verify", "stage-retain", "stage-preinstall", "stage-manager", "replacement-prep", "snapshot", "install", "reconcile", "activation", "cleanup", "rollback"] as const;
export type UpdateStep = (typeof UPDATE_STEPS)[number];

/** Numbers only: milliseconds per step (0 for a step this update did not reach), wall time, and the exit code. */
export interface UpdateTiming { startedAt: number; totalMs: number; exitCode: number; stepsMs: Record<UpdateStep, number> }

let active: { startedAt: number; clock: number; step?: UpdateStep; reached: boolean; stepsMs: Record<UpdateStep, number> } | undefined;

const emptySteps = (): Record<UpdateStep, number> => Object.fromEntries(UPDATE_STEPS.map(step => [step, 0])) as Record<UpdateStep, number>;

function charge(now: number): void {
  if (active?.step) active.stepsMs[active.step] += Math.round(now - active.clock);
  if (active) active.clock = now;
}

/** Charge the time from here on to a step, or to none when called without one. Does nothing outside a timed update. */
export function updateStep(step?: UpdateStep): void {
  if (!active) return;
  charge(performance.now());
  active.step = step;
  if (step) active.reached = true;
}

function writeTiming(timing: UpdateTiming): void {
  const path = join(homeCotalDir(), "update-attempt.json");
  let previous: Record<string, unknown> = { failures: 0, result: "not checked", next: Date.now() + UPDATE_HOUR_MS };
  try { previous = JSON.parse(readFileSync(path, "utf8")); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") return; }
  if (!previous || typeof previous !== "object" || Array.isArray(previous)) return;
  mkSecretDir(homeCotalDir());
  writeSecretFileAtomic(path, `${JSON.stringify({ ...previous, lastAttemptTiming: timing }, null, 2)}\n`);
}

/** Time one update and store the result in update-attempt.json after the update has written its own record. A run that is refused before its first step writes nothing: another updater may own the file. A timing failure never changes the update. */
export async function withUpdateTiming<T>(run: () => Promise<T>): Promise<T> {
  if (active) return run();
  const started = { startedAt: Date.now(), clock: performance.now() };
  active = { ...started, reached: false, stepsMs: emptySteps() };
  let thrown = false;
  try { return await run(); }
  catch (error) { thrown = true; throw error; }
  finally {
    const state = active;
    charge(performance.now());
    active = undefined;
    try {
      if (state.reached) writeTiming({ startedAt: state.startedAt, totalMs: Math.round(performance.now() - started.clock), exitCode: thrown ? 1 : Number(process.exitCode ?? 0) || 0, stepsMs: state.stepsMs });
    } catch { /* The update must not fail because its timing could not be saved. */ }
  }
}
