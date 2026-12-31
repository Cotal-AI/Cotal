import { hasCurrentConnectorSelection } from "@cotal-ai/workspace";
import { extensionPromotionPending } from "./extension-stage.js";
import { asksForHelp } from "./leading-flags.js";

const WRITING_FLAGS = new Set(["--repair", "--reset", "--force"]);

/**
 * Whether `ext seed` could write before it reaches its own steady-state answer: a maintenance flag, a
 * promotion journal for the extensions folder to finish, or a connector selection to make or repair.
 * The seed gate and `reconcile` run those steps ahead of the registry reads, so the whole surface has to be
 * registered before them, as a full start has it. Reads only. A read that fails counts as work, so the
 * failure then comes from the step that reads it, with the surface complete.
 */
export function seedMayWrite(words: readonly string[]): boolean {
  if (asksForHelp(words)) return false;
  if (words.some((word) => WRITING_FLAGS.has(word))) return true;
  try {
    return extensionPromotionPending() || !hasCurrentConnectorSelection({ allowUnretained: true, restored: true });
  } catch {
    return true;
  }
}
