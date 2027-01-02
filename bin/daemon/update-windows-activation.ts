import { claimUpdateClosureAccess, deferredUpdateActivation, readUpdateRecovery, recordUpdateActivation, win32ProcessBinding } from "@cotal-ai/workspace";
import { queryDaemon } from "./client.js";
import { daemonPaths } from "./endpoint.js";
import { readLifetimeRecord } from "./lifetime.js";
import { readReceipt } from "./install-receipt.js";
import { installedDaemonIdentity } from "./install.js";
import { scheduledTaskService } from "./install-win32.js";
import { nativeRun } from "./install-native-run.js";
import { checkWindowsRecordedUnit } from "./ownership-win32.js";
import { installedGenerationVersion } from "./generation.js";
import { nextWindowsGeneration } from "./update-generation-win32.js";
import { windowsServiceStartWait } from "./update-handoff-limit.js";
import { saveWindowsActivation, windowsActivationDeferred } from "./update-windows-result.js";

/** Record the authenticated running generation before the worker can replace the package. */
export async function captureWindowsAutomaticActivation(nonce: string): Promise<{ activate(): Promise<void>; startNext(deadline: number | undefined): Promise<void> }> {
  if (process.platform !== "win32") throw new Error("automatic Windows activation requires Windows");
  const paths = daemonPaths();
  const receipt = readReceipt(paths);
  if (!receipt) throw new Error("automatic activation does not own this daemon installation");
  const identity = installedDaemonIdentity(paths);
  if (!identity.same) throw new Error("automatic activation does not own this daemon installation");
  const task = scheduledTaskService(nativeRun);
  checkWindowsRecordedUnit(paths, receipt, task);
  const native = task.inspect(receipt);
  if (!native.present || native.enabled !== true || native.instances !== 1) throw new Error("automatic activation requires one enabled owned daemon task instance");
  const reply = await queryDaemon({ paths });
  if (!reply.ok) throw new Error("the owned daemon refused activation capture");
  const old = readLifetimeRecord(paths.lock);
  if (!old?.start || old.pid !== reply.result.pid) throw new Error("the owned daemon lifetime changed before activation capture");
  const pin = win32ProcessBinding().pinProcess(old.pid);
  try {
    const after = readLifetimeRecord(paths.lock);
    if (pin.token !== old.start || pin.exited() || after?.pid !== old.pid || after.start !== old.start || JSON.stringify(readReceipt(paths)) !== JSON.stringify(receipt)) throw new Error("the owned daemon changed during activation capture");
  } finally { pin.close(); }
  const source = reply.result.version;
  const retainsManagers = reply.result.hostedHandoff === true;
  saveWindowsActivation({ v: 1, nonce, source, target: source, activation: "pending", observedAt: Date.now() });
  // An update never fails for this: without it the service's own timer starts the next one.
  const next = retainsManagers ? await nextWindowsGeneration(paths).catch(() => undefined) : undefined;
  let released = false;
  return {
    async activate() {
      const target = installedGenerationVersion(identity.installedEntry);
      if (readUpdateRecovery()) throw new Error("the installed release still has an unresolved update recovery record");
      const release = claimUpdateClosureAccess();
      try {
        const entry = identity.installedEntry;
        if (target !== source && retainsManagers && deferredUpdateActivation(entry, target) === windowsActivationDeferred) {
          recordUpdateActivation(entry, target);
          saveWindowsActivation({ v: 1, nonce, source, target, activation: "released", observedAt: Date.now() });
          released = true;
        } else saveWindowsActivation({ v: 1, nonce, source, target, activation: target === source ? "not-needed" : "deferred", observedAt: Date.now() });
      } finally { release(); }
    },
    /** The running service ends by itself once it has seen the released version. Starts the next one then. */
    async startNext(deadline) { if (released) await next?.start(windowsServiceStartWait(deadline)); },
  };
}
