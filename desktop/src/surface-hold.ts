import type { SurfaceWord } from "./model.js";

/** A state other than Working is shown only after it has lasted this long. */
export const HOLD_MS = 60_000;

/** What was last shown, and since when the drop that is being held back has lasted. */
export interface Held<T extends { word: SurfaceWord }> { shown: T; since?: number }

/** Only a drop from Working to Reconnecting is held back. Working and Needs you show at once, and so do the first
 *  reading and a manual check. The memory it is given is never changed, so asking again at the same moment gives the
 *  same answer and asking more often never restarts the clock. */
export function holdSurface<T extends { word: SurfaceWord }>(memory: Held<T> | undefined, raw: T, now: number, manual = false): { surface: T; memory: Held<T> } {
  const holding = memory !== undefined && !manual && memory.shown.word === "Working" && raw.word === "Reconnecting";
  if (!holding) return { surface: raw, memory: { shown: raw } };
  const since = memory.since ?? now;
  if (now - since >= HOLD_MS) return { surface: raw, memory: { shown: raw } };
  return { surface: memory.shown, memory: { shown: memory.shown, since } };
}

/** When the word being held back is due to be shown, or undefined when nothing is held. */
export function holdDueAt(memory: Held<{ word: SurfaceWord }> | undefined): number | undefined {
  return memory?.since === undefined ? undefined : memory.since + HOLD_MS;
}

/** The local background service stays Reconnecting while it is silent, and needs the person once it has been silent this long. */
export const SILENCE_MS = 120_000;

/** Since when the service has been silent. */
export interface Silence { since: number }

/** The count starts at the first silent reading, is not restarted by later silent readings or by a manual check, and ends at the first
 *  reading that was answered. The memory it is given is never changed. */
export function observeSilence(memory: Silence | undefined, silent: boolean, now: number): { expired: boolean; memory: Silence | undefined } {
  if (!silent) return { expired: false, memory: undefined };
  const since = memory?.since ?? now;
  return { expired: now - since >= SILENCE_MS, memory: { since } };
}

/** When a silence that has not expired yet is due to, or undefined when the service is not silent. */
export function silenceDueAt(memory: Silence | undefined): number | undefined {
  return memory === undefined ? undefined : memory.since + SILENCE_MS;
}
