import { rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { rejectionText } from "./cleanup.js";
import { assertLifecycleToken, LIFECYCLE_TOKEN } from "./subject-grammar.js";

/** The directory a connector keeps one seat lifecycle's harness store in, such as its database.
 *  Keyed by the lifecycle, not the name: a restart, a wake or a resume of that lifecycle finds it
 *  again, and no later seat of the same name ever opens it. Whoever ends the lifecycle removes it
 *  with {@link removeSeatStore}: the manager when it retires the seat, a foreground spawn when its
 *  agent exits. */
export function seatStoreDir(root: string, lifecycleUid: string): string {
  return join(resolve(root), ".cotal", "seat-stores", assertLifecycleToken(lifecycleUid));
}

/** Remove a lifecycle's store once the lifecycle has ended for good. A store that cannot be removed
 *  is reported and left in place, because the rest of the lifecycle's cleanup must still run. */
export function removeSeatStore(root: string, lifecycleUid: string): void {
  // A uid that is not a lifecycle token never had a store: seatStoreDir refuses to name one.
  if (!LIFECYCLE_TOKEN.test(lifecycleUid)) return;
  const dir = seatStoreDir(root, lifecycleUid);
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  } catch (error) {
    console.error(`could not remove the seat store ${dir}: ${rejectionText(error)}`);
  }
}
