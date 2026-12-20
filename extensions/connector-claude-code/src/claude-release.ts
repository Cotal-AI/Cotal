/**
 * The one Claude Code release floor Cotal's command mod and its plan card share, and the one parser
 * both read a reported version with.
 *
 * The command mod uses the mod API from 2.1.330. The plan card takes its version only from the mod's
 * hello, so the same floor applies to it. Claude Code's changelog records, at 2.1.285, the fix of a
 * missing or outdated same-response plan in hooks; 2.1.330 includes it.
 */

/** The oldest Claude Code with the mod API the command mod uses. */
export const CLAUDE_FLOOR = [2, 1, 330] as const;
export const CLAUDE_FLOOR_TEXT = CLAUDE_FLOOR.join(".");

/** An exact `major.minor.patch` release: no prerelease, no build suffix, no fourth part, no padding. */
const RELEASE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

/** Why Claude Code reporting `version` is not a release at or above {@link CLAUDE_FLOOR}, or undefined
 *  when it is one. */
export function claudeReleaseRefusal(version: string): string | undefined {
  const release = RELEASE.exec(version);
  if (!release) return `Claude Code reported version ${version}, which is not an exact release`;
  for (const [i, floor] of CLAUDE_FLOOR.entries()) {
    const part = Number(release[i + 1]);
    if (part !== floor) return part < floor ? `Claude Code ${version} is older than ${CLAUDE_FLOOR_TEXT}` : undefined;
  }
  return undefined;
}
