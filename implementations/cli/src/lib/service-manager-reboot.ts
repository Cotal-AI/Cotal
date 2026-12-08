import { lstatSync } from "node:fs";
import { dirname } from "node:path";
import {
  MANAGER_PIDFILE, assertRecordIdentity, canonicalLocalProcessPath, disarmManagerShutdownIntent, formatRecord, identityPinPath, managerShutdownIntentArmedBy,
  protectedLocalDirectory, readLocalRecordSource, readServiceStopRequest, releaseRetainedServiceStop, removePidPair, resolveNativeServiceTarget, stopReservationPath,
} from "@cotal-ai/workspace";
import type { ServiceInstance } from "./service-instances.js";

/** The caller holds the definition lock and has proved this Manager ran on a previous boot. Retire
 * only custody that belongs to that launch. This does not confirm a native stop or agent cleanup. */
export function retirePreviousBootManagerStop(options: Readonly<Record<string, unknown>>, value: ServiceInstance, stateDirectory: string, requestId?: string): boolean {
  const target = value.process;
  if (!target) return false;
  const local = resolveNativeServiceTarget(String(options.root), value.space, options.server as string | undefined);
  const pidPath = canonicalLocalProcessPath(MANAGER_PIDFILE, local);
  const request = readServiceStopRequest({ ...value, stateDirectory });
  if (requestId !== undefined && request?.requestId !== requestId) return false;
  if (request && (request.preserved || request.target.pid !== target.pid || request.target.token !== target.token)) return false;
  const state = dirname(pidPath);
  if (!lstatSync(state, { throwIfNoEntry: false })) return true;
  protectedLocalDirectory(state);
  // Clear only this launch's PID pair when it cannot also identify a live process on this boot.
  // A different PID record remains subject to the normal launch custody checks.
  const pid = readLocalRecordSource(pidPath, 128, true)?.toString("utf8").trim();
  const pin = pid === String(target.pid) ? readLocalRecordSource(identityPinPath(pidPath), 1024, true)?.toString("utf8") : undefined;
  if (request) {
    const intent = managerShutdownIntentArmedBy(local, target, request.stopper);
    if (intent === "other" || !releaseRetainedServiceStop(stopReservationPath(pidPath), request.stopper)) return false;
    if (intent === "exact") disarmManagerShutdownIntent(local);
  }
  if (pin?.trim() === formatRecord(target)) {
    const identity = assertRecordIdentity(target).kind;
    if (identity === "gone" || identity === "mismatch") removePidPair(pidPath, String(target.pid), target);
  }
  return true;
}
