/** The one notice an update to the first version with remote skill management owes a computer. */
import { readUpdateRecoveryState, SKILLS_FROM_CLOUD_NOTICE } from "@cotal-ai/workspace";
import { compareSemver } from "../seed/reconcile.js";
import type { UpdateRuntime } from "./update.js";

/** The last release whose Manager could not change skills for its owner remotely (before Manager revision 69). */
const LAST_WITHOUT = "0.240.0";

/** Say it once an update that crossed that version ended well. The update's own exit code is passed through. */
export function reportSkillsUpdate(rt: Pick<UpdateRuntime, "env" | "out">, current: string, code: number): number {
  if (code !== 0) return code;
  if (!knownBefore(rt.env.COTAL_UPDATE_PREVIOUS_VERSION, current)) rt.out(SKILLS_FROM_CLOUD_NOTICE);
  return code;
}

/** Whether the version before this update is known to have had it. A version nobody can read is not, and never fails
 *  an update that ended well. */
function knownBefore(named: string | undefined, current: string): boolean {
  const state = readUpdateRecoveryState();
  const previous = (state.kind === "valid" ? state.record.previous : undefined) ?? named;
  if (!previous) return false;
  try { return compareSemver(previous, current) >= 0 || compareSemver(previous, LAST_WITHOUT) > 0; }
  catch { return false; }
}
