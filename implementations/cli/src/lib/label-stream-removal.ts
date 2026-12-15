import type { CommitIntentRecord, MaintenanceLock } from "@cotal-ai/workspace";
import { codeSpan } from "@cotal-ai/workspace";
import type { BrokerCheckCaller } from "./display-label-store.js";
import { removeDriftedDisplayLabels } from "./restore-streams.js";
import { assertNoMaintenanceBroker, onTargetBroker, resumeInterruptedRestore } from "./restore.js";
import { assertRestoreStoreOpenable } from "./restore-listener-spawn.js";
import { displayCmd } from "./self-exec.js";

const removesStream: BrokerCheckCaller = { ending: "removed", again: "this command" };

/** The target's listener is running: `cotal up` adopts it, so the removal step refuses. */
export class ListenerRunning extends Error {}

/** With the root's maintenance lock held by the caller, opens the stopped target of an earlier release's
 *  commit intent after `assertRestoreStoreOpenable`, the very checks `cotal up` makes before it opens it,
 *  and removes the label stream only if it is not an empty one that `cotal up` accepts (sealed, or left
 *  unsealed and empty by a crash). A running listener is not opened
 *  behind: `cotal up` adopts it, so that is a refusal. The result is undefined when nothing was removed. */
export async function removeLabelStreamOfStoppedTarget(root: string, journal: CommitIntentRecord, lock: MaintenanceLock, announce: (stream: string, rows: number) => void): Promise<{ stream: string; rows: number } | undefined> {
  const prepared = resumeInterruptedRestore(root, journal);
  if (await assertRestoreStoreOpenable(prepared) === "adopt")
    throw new ListenerRunning(`restore attempt ${prepared.attemptId}: its listener is running; ${codeSpan(`${displayCmd()} up`)} adopts it; nothing was removed`);
  assertNoMaintenanceBroker(root, journal, lock, removesStream);
  let removed: { stream: string; rows: number } | undefined;
  await onTargetBroker(root, journal, "removed", async (broker, labelFiles) => { removed = await removeDriftedDisplayLabels(broker, journal.space, labelFiles, announce); });
  return removed;
}
