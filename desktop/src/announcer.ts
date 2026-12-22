/** By region, the sentence a press last asked for, until the next animation frame: a write still waiting for that frame, or a
 *  mark left by a write made at once. Presses before the next animation frame are said once, and a press after it says the
 *  reason again. */
const pending = new WeakMap<HTMLElement, { frame: number; message: string }>();

/**
 * Say `message` in the live region `region`. By default the region is set only when its text differs, so a notice that a refresh
 * repeats is not spoken again. With `again`, the path a person's press takes, a region that already holds the message is emptied
 * and set again one animation frame later: a live region speaks on a change, and an empty-then-same change in one task may not be
 * one. A new message with `again` is written at once and marks that frame. Presses before the next animation frame are said once,
 * and a press after it says the reason again: a call for the message waiting or marked returns, and a different message cancels
 * the frame and is written at once.
 */
export function announceIn(region: HTMLElement, message: string, options: { again?: boolean } = {}): void {
  const waiting = pending.get(region);
  if (waiting?.message === message) return;
  if (waiting) { cancelAnimationFrame(waiting.frame); pending.delete(region); }
  if (region.textContent !== message) {
    region.textContent = message;
    if (options.again) pending.set(region, { message, frame: requestAnimationFrame(() => { pending.delete(region); }) });
    return;
  }
  if (!options.again) return;
  region.textContent = "";
  pending.set(region, { message, frame: requestAnimationFrame(() => { pending.delete(region); region.textContent = message; }) });
}
