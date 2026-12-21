/**
 * The local Managers one update works over, with its `--on` selector resolved.
 *
 * The resolver lives here rather than in `lib/update-managers.ts` because `lib/manager-choice.ts`
 * reaches the command layer: `manager-choice` imports `transient`, which imports
 * `broker-store-health`, which imports `commands/down.js`, which imports `commands/service-set-stop.ts`,
 * which reads `STACK_DEFINITION` from `lib/stack-journal.js` at its top level. With that edge in
 * `lib/update-managers.ts`, `stack-journal` reached back into itself through `service-process` and
 * the seed reconcile, and every `cotal` command died at import with a TDZ error on that constant.
 */
import { managerPin } from "../lib/manager-choice.js";
import { selectOwnManagers, type OwnManagerSelection } from "../lib/update-managers.js";

/** Resolve `--on`, then select. A selector this command cannot resolve is an incomplete census
 *  rather than a refusal: the update's steps over local roots never fail the command. */
export async function selectUpdateManagers(target: Record<string, unknown>): Promise<OwnManagerSelection> {
  let on: string | undefined;
  try {
    on = typeof target.on === "string" ? await managerPin(target, "cotal update") : undefined;
  } catch (error) {
    return { managers: [], census: "unreadable", reason: error instanceof Error ? error.message : String(error) };
  }
  return selectOwnManagers(target, on);
}
