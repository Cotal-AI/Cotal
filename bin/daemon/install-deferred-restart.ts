import { darwinLaunchdJob } from "@cotal-ai/seat";
import { readLocalRecordSource } from "@cotal-ai/workspace";
import { daemonUserServiceEnv } from "./endpoint.js";
import { observeSystemdRepairUnit } from "./install-linux-repair.js";
import { nativeRun } from "./install-native-run.js";
import type { UnitReceipt } from "./install.js";
import { processBirth, readLifetimeRecord } from "./lifetime.js";
import { sourceDigest } from "./service-repair.js";

export type DeferredRestartIdentity = { pid: number; start: string; receiptKey: string };

/** Recheck the recorded service and its exact live native owner under the service-repair lock. */
export function assertDeferredRestartIdentity(lockFile: string, receipt: UnitReceipt, launchAgent: boolean, deferred: DeferredRestartIdentity, sameInstallation: () => boolean): void {
  if (`${receipt.installedAt}:${receipt.unitSha256}` !== deferred.receiptKey || !sameInstallation()) throw new Error("the recorded service changed before activation");
  const source = readLocalRecordSource(receipt.unitPath, 64 * 1024, true)?.toString("utf8");
  if (!source || sourceDigest(source) !== receipt.unitSha256) throw new Error("the recorded service source changed before activation");
  const job = launchAgent ? darwinLaunchdJob(receipt.unit) : undefined;
  const pid = launchAgent ? (job?.state === "loaded" ? job.job.pid : undefined)
    : observeSystemdRepairUnit((file, args, env, timeout) => nativeRun(file, args, env ?? daemonUserServiceEnv(), timeout), receipt, source).pid;
  const owner = readLifetimeRecord(lockFile);
  if (pid !== deferred.pid || !owner || owner.pid !== pid || owner.start !== deferred.start || processBirth(pid) !== deferred.start) throw new Error("the recorded native daemon changed before activation");
}
