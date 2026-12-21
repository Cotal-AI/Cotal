/** Pending repeats, by region: an announcement made before the frame cancels the repeat it would otherwise overwrite. */
const pending = new WeakMap<HTMLElement, number>();

/**
 * Say `message` in the live region `region`. By default the region is set only when its text differs, so a notice that a refresh
 * repeats is not spoken again. With `again`, the path a person's press takes, a region that already holds the message is emptied
 * and set again one animation frame later: a live region speaks on a change, and an empty-then-same change in one task may not be
 * one.
 */
export function announceIn(region: HTMLElement, message: string, options: { again?: boolean } = {}): void {
  const waiting = pending.get(region);
  if (waiting !== undefined) { cancelAnimationFrame(waiting); pending.delete(region); }
  if (region.textContent !== message) { region.textContent = message; return; }
  if (!options.again) return;
  region.textContent = "";
  pending.set(region, requestAnimationFrame(() => { pending.delete(region); region.textContent = message; }));
}
