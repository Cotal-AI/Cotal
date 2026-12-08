import { isReachable } from "@cotal-ai/core";
import type { CommitIntentRecord, MaintenanceLock } from "@cotal-ai/workspace";
import { removeDriftedDisplayLabels } from "./restore-streams.js";
import { assertNoMaintenanceBroker, onTargetBroker, resumeInterruptedRestore } from "./restore.js";
import { assertNoUnboundRestoreListener } from "./restore-listener-spawn.js";

/** With the root's maintenance lock held by the caller, opens the stopped target of an earlier release's
 *  commit intent behind the checks `cotal up` makes before it opens it, and removes the label stream
 *  only if it is not the sealed empty one. The result is undefined when nothing was removed. */
export async function removeLabelStreamOfStoppedTarget(root: string, journal: CommitIntentRecord, lock: MaintenanceLock, announce: (stream: string, rows: number) => void): Promise<{ stream: string; rows: number } | undefined> {
  const prepared = resumeInterruptedRestore(root, journal);
  assertNoUnboundRestoreListener(prepared);
  if (await isReachable(prepared.server))
    throw new Error(`restore attempt ${prepared.attemptId} refuses the occupied foreign listener at ${prepared.server}`);
  assertNoMaintenanceBroker(root, journal, lock);
  let removed: { stream: string; rows: number } | undefined;
  await onTargetBroker(root, journal, async (broker, labelFiles) => { removed = await removeDriftedDisplayLabels(broker, journal.space, labelFiles, announce); });
  return removed;
}
