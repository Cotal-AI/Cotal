/** The repeat waiting for its frame, by region, and the message it will set. Presses closer together than one animation frame
 *  are said once. */
const pending = new WeakMap<HTMLElement, { frame: number; message: string }>();

/**
 * Say `message` in the live region `region`. By default the region is set only when its text differs, so a notice that a refresh
 * repeats is not spoken again. With `again`, the path a person's press takes, a region that already holds the message is emptied
 * and set again one animation frame later: a live region speaks on a change, and an empty-then-same change in one task may not be
 * one. Presses closer together than one animation frame are said once: a call for the message already waiting leaves its frame
 * alone, and a different message cancels that frame and is written at once.
 */
export function announceIn(region: HTMLElement, message: string, options: { again?: boolean } = {}): void {
  const waiting = pending.get(region);
  if (waiting?.message === message) return;
  if (waiting) { cancelAnimationFrame(waiting.frame); pending.delete(region); }
  if (region.textContent !== message) { region.textContent = message; return; }
  if (!options.again) return;
  region.textContent = "";
  pending.set(region, { message, frame: requestAnimationFrame(() => { pending.delete(region); region.textContent = message; }) });
}
