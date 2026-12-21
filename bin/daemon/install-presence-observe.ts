import { lstatSync } from "node:fs";
import { inspectLock } from "@cotal-ai/core";
import { CommandFailure } from "@cotal-ai/workspace";
import type { DaemonPaths } from "./endpoint.js";
import { unitReceiptFile } from "./install-receipt.js";
import { startupRecoveryReceiptLockFile } from "./startup-recovery.js";

/** The presence check's observe-mode reads of one round (install.ts, nativeDaemonPresence): it refuses while another live process
 *  holds the startup-recovery lock, and answers present when the receipt exists. */
export function observedRecoveryOrReceipt(paths: Pick<DaemonPaths, "state">): "present" | undefined {
  const recovery = inspectLock(startupRecoveryReceiptLockFile(paths));
  if (recovery.state === "active" && recovery.owner.pid !== process.pid) throw new CommandFailure("refused", "CONFLICT", "the daemon service is recovering an interrupted update; retry once startup recovery finishes");
  if (lstatSync(unitReceiptFile(paths), { throwIfNoEntry: false })) return "present";
  return undefined;
}
