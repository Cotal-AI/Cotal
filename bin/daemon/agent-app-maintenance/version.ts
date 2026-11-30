/** Release versions as the makers' feeds and executables write them: three numbers, nothing else.
 *  Anything else cannot be ordered safely, so callers treat it as unknown. */
export const SEMVER = /^(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/;

/** Negative when `a` is older than `b`, zero when equal, positive when newer. Both must match SEMVER. */
export function compareVersions(a: string, b: string): number {
  const x = SEMVER.exec(a)!.slice(1).map(Number), y = SEMVER.exec(b)!.slice(1).map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! - y[i]!;
  return 0;
}

/** The update state for an installed version and the channel's newest, when both are known.
 *  An older or missing feed answer is unknown, never current. */
export function updateState(installed: string, offered: string | undefined): { state: "available"; version: string } | { state: "current" } | { state: "unknown" } {
  if (!offered || !SEMVER.test(offered) || !SEMVER.test(installed)) return { state: "unknown" };
  const order = compareVersions(offered, installed);
  return order < 0 ? { state: "unknown" } : order === 0 ? { state: "current" } : { state: "available", version: offered };
}
