import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writeSecretFileAtomic } from "@cotal-ai/core";
import { keepPrivateDir } from "./private-dir.js";
import { homeCotalDir } from "./cotal-home.js";
import { UPDATE_HOUR_MS } from "./update-check.js";

/** The only step names a timing record can hold. */
export const UPDATE_STEPS = ["latest", "archives", "closure", "stage-install", "stage-verify", "stage-retain", "stage-preinstall", "stage-manager", "replacement-prep", "snapshot", "install", "reconcile", "activation", "cleanup", "rollback"] as const;
export type UpdateStep = (typeof UPDATE_STEPS)[number];

/** The only part names a timing record can hold: pieces of the `archives` and `reconcile` steps. */
export const UPDATE_PARTS = ["archives-view", "archives-cache", "reconcile-seed", "reconcile-verify", "reconcile-refresh", "reconcile-replay"] as const;
export type UpdatePart = (typeof UPDATE_PARTS)[number];

/** Numbers only: milliseconds per step (0 for a step this update did not reach), wall time, and the exit code. `partsMs` times named
 *  pieces of two steps; a piece can lie inside another (the verify children run inside the seed set), so parts are not summed.
 *  `snapshotEntries` is how many paths the snapshot copy visited, when this update took one. */
export interface UpdateTiming { startedAt: number; totalMs: number; exitCode: number; stepsMs: Record<UpdateStep, number>; partsMs: Record<UpdatePart, number>; snapshotEntries?: number }

interface Active { startedAt: number; clock: number; step?: UpdateStep; reached: boolean; stepsMs: Record<UpdateStep, number>; partsMs: Record<UpdatePart, number>; snapshotEntries?: number }
let active: Active | undefined;

const zeroed = <K extends string>(names: readonly K[]): Record<K, number> => Object.fromEntries(names.map(name => [name, 0])) as Record<K, number>;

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

/** Start timing one named piece of a step. The returned function ends it, once. Does nothing outside a timed update. */
export function startUpdatePart(part: UpdatePart): () => void {
  const state = active;
  if (!state) return () => {};
  const started = performance.now();
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    state.partsMs[part] += Math.round(performance.now() - started);
  };
}

/** Run `work` and charge its wall time to a named part, also when it throws. */
export async function timeUpdatePart<T>(part: UpdatePart, work: () => Promise<T>): Promise<T> {
  const end = startUpdatePart(part);
  try { return await work(); } finally { end(); }
}

/** Record how many paths a snapshot copy visited. Does nothing outside a timed update. */
export function updateSnapshotEntries(entries: number): void {
  if (active) active.snapshotEntries = (active.snapshotEntries ?? 0) + entries;
}

const attemptPath = () => join(homeCotalDir(), "update-attempt.json");

/** The attempt record as an object, a fresh one when there is none, or undefined when it cannot be read as one and must be left alone. */
function attemptRecord(): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(attemptPath(), "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { failures: 0, result: "not checked", next: Date.now() + UPDATE_HOUR_MS } : undefined;
  }
}

function saveRecord(record: Record<string, unknown>): void {
  keepPrivateDir(homeCotalDir());
  writeSecretFileAtomic(attemptPath(), `${JSON.stringify(record, null, 2)}\n`);
}

/** What a reconcile child leaves for the update that spawned it: the parts it timed, and when it started. */
interface Handoff { at: number; partsMs: Record<UpdatePart, number> }

/** The hand-off a child left since `startedAt`, as numbers, or none. An older one belongs to an earlier update. */
function adoptHandoff(previous: Record<string, unknown>, startedAt: number): Record<UpdatePart, number> | undefined {
  const handoff = (previous.lastAttemptTiming as { partsHandoff?: Partial<Handoff> } | undefined)?.partsHandoff;
  if (!handoff || typeof handoff.at !== "number" || handoff.at < startedAt || !handoff.partsMs) return undefined;
  const parts = zeroed(UPDATE_PARTS);
  for (const part of UPDATE_PARTS) { const ms = handoff.partsMs[part]; if (typeof ms === "number" && Number.isFinite(ms) && ms >= 0) parts[part] = ms; }
  return parts;
}

function writeTiming(timing: UpdateTiming): void {
  const previous = attemptRecord();
  if (!previous) return;
  const adopted = adoptHandoff(previous, timing.startedAt);
  const partsMs = { ...timing.partsMs };
  if (adopted) for (const part of UPDATE_PARTS) partsMs[part] += adopted[part];
  saveRecord({ ...previous, lastAttemptTiming: { ...timing, partsMs } });
}

/** Time one update and store the result in update-attempt.json after the update has written its own record. A run that is refused before its first step writes nothing: another updater may own the file. A timing failure never changes the update. */
export async function withUpdateTiming<T>(run: () => Promise<T>): Promise<T> {
  if (active) return run();
  const started = { startedAt: Date.now(), clock: performance.now() };
  active = { ...started, reached: false, stepsMs: zeroed(UPDATE_STEPS), partsMs: zeroed(UPDATE_PARTS) };
  let thrown = false;
  try { return await run(); }
  catch (error) { thrown = true; throw error; }
  finally {
    const state = active;
    charge(performance.now());
    active = undefined;
    try {
      if (state.reached) writeTiming({ startedAt: state.startedAt, totalMs: Math.round(performance.now() - started.clock), exitCode: thrown ? 1 : Number(process.exitCode ?? 0) || 0, stepsMs: state.stepsMs, partsMs: state.partsMs, ...(state.snapshotEntries === undefined ? {} : { snapshotEntries: state.snapshotEntries }) });
    } catch { /* The update must not fail because its timing could not be saved. */ }
  }
}

/** Time the parts of a reconcile that runs in a child of an update, and leave them in update-attempt.json for that update to add to its
 *  own record. The child writes no record of its own. A timing failure never changes the reconcile. */
export async function withChildUpdateParts<T>(run: () => Promise<T>): Promise<T> {
  if (active) return run();
  const at = Date.now();
  active = { startedAt: at, clock: performance.now(), reached: false, stepsMs: zeroed(UPDATE_STEPS), partsMs: zeroed(UPDATE_PARTS) };
  try { return await run(); }
  finally {
    const state = active;
    active = undefined;
    try { if (UPDATE_PARTS.some(part => state.partsMs[part] > 0)) handOffParts({ at, partsMs: state.partsMs }); } catch { /* Timing evidence must not fail a reconcile. */ }
  }
}

function handOffParts(handoff: Handoff): void {
  const previous = attemptRecord();
  if (!previous) return;
  const timing = previous.lastAttemptTiming && typeof previous.lastAttemptTiming === "object" ? previous.lastAttemptTiming as Record<string, unknown> : {};
  saveRecord({ ...previous, lastAttemptTiming: { ...timing, partsHandoff: handoff } });
}
