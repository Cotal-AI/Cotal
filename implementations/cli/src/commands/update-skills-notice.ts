/** What an update to the first version with remote skill management and files by default owes a computer. */
import { readUpdateRecoveryState, SKILLS_FROM_CLOUD_NOTICE } from "@cotal-ai/workspace";
import { compareSemver } from "../seed/reconcile.js";
import type { UpdateRuntime } from "./update.js";

/** The last release whose Manager could not change skills for its owner remotely, nor hand a file permission on. */
const LAST_WITHOUT = "0.240.0";

export const HELPER_FILES_NOTICE = "A helper that an agent starts now gets that agent's permission to send and open files. To start one without it, write `capabilities: []` in its persona. Do that again in a persona you saved with an empty list before this update, because the list was not kept in its file.";

/** Say both once an update that crossed that version ended well. The update's own exit code is passed through. */
export function reportSkillsUpdate(rt: Pick<UpdateRuntime, "env" | "out">, current: string, code: number): number {
  if (code !== 0) return code;
  if (!knownBefore(rt.env.COTAL_UPDATE_PREVIOUS_VERSION, current)) { rt.out(SKILLS_FROM_CLOUD_NOTICE); rt.out(HELPER_FILES_NOTICE); }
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
