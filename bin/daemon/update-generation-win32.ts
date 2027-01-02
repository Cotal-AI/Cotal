import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { acquireLockAsync } from "@cotal-ai/core";
import { CommandFailure, win32ProcessBinding, type Win32ProcessPin } from "@cotal-ai/workspace";
import { queryDaemon } from "./client.js";
import { EndpointRefusal, type DaemonPaths } from "./endpoint.js";
import { excludeLifetime, processBirth, readLifetimeRecord } from "./lifetime.js";
import { readReceipt } from "./install-receipt.js";
import { scheduledTaskService } from "./install-win32.js";
import { checkWindowsRecordedUnit } from "./ownership-win32.js";
import { recordedSourceIdentity } from "./install-identity.js";
import { daemonArgv } from "@cotal-ai/cli";
import type { NativeRun } from "./install.js";
import { foreignDaemonUpdateReport } from "./guidance.js";
import { personStopped } from "./service-stop.js";

let captured: { paths: DaemonPaths; pin?: Win32ProcessPin; receipt: string } | undefined;

/** Retain the authenticated old generation, or confirm no live daemon holds the lock, before reconciliation. */
export async function captureWindowsGeneration(paths: DaemonPaths): Promise<void> {
  if (process.platform !== "win32" || captured) return;
  const receipt = readReceipt(paths);
  if (!receipt) return;
  try {
    const reply = await queryDaemon({ paths });
    if (!reply.ok) throw new Error("the Windows daemon refused its initial generation observation");
    const before = readLifetimeRecord(paths.lock);
    if (!before?.start || before.pid !== reply.result.pid) throw new Error("the Windows daemon lifetime changed before capture");
    const pin = win32ProcessBinding().pinProcess(before.pid);
    try {
      const after = readLifetimeRecord(paths.lock);
      if (pin.token !== before.start || pin.exited() || after?.pid !== before.pid || after.start !== before.start)
        throw new Error("the Windows daemon lifetime changed during capture");
      captured = { paths, pin, receipt: JSON.stringify(receipt) };
    } finally { if (captured?.pin !== pin) pin.close(); }
  } catch (error) {
    if (error instanceof EndpointRefusal && error.code === "NOT_RUNNING") {
      const before = readLifetimeRecord(paths.lock);
      if (before?.start && processBirth(before.pid) === before.start) {
        const pin = win32ProcessBinding().pinProcess(before.pid);
        try {
          const after = readLifetimeRecord(paths.lock);
          if (pin.token === before.start && !pin.exited() && after?.pid === before.pid && after.start === before.start) {
            captured = { paths, pin, receipt: JSON.stringify(receipt) };
            return;
          }
        } finally { if (captured?.pin !== pin) pin.close(); }
      }
      let absent = !existsSync(paths.lock) || (before?.start !== undefined && processBirth(before.pid) !== before.start);
      if (!before && !absent) {
        const exclusion = excludeLifetime(paths.lock);
        exclusion.release();
        absent = true;
      }
      if (!absent) throw new Error("the Windows daemon lifetime changed during capture");
      captured = { paths, receipt: JSON.stringify(receipt) };
      return;
    }
    throw error;
  }
}

/** Release an old-generation observation on every update outcome. */
export function closeWindowsGeneration(): void {
  captured?.pin?.close(); captured = undefined;
}

/** Native supervision after a published Windows daemon exits successfully needs an explicit Run. `poll` answers true once the next one runs,
 *  false where it is not to be started, and nothing while the old one still lives. */
export async function windowsGenerationLifecycle(paths: DaemonPaths, remainingMs: () => number, quiet = false): Promise<{ poll(remainingMs: number): Promise<boolean | void>; close(): void }> {
  if (process.platform === "win32" && !captured) await captureWindowsGeneration(paths);
  if (process.platform !== "win32" || !captured || captured.paths.lock !== paths.lock)
    throw new Error("the Windows update has no retained authenticated daemon lifetime");
  const retained = captured;
  let started = false;
  const run: NativeRun = (file, args, env) => {
    const remaining = remainingMs();
    if (remaining <= 0) throw new Error("Windows generation startup exceeded the update readiness deadline");
    const result = spawnSync(file, args, { env, encoding: "utf8", timeout: Math.min(30_000, remaining), maxBuffer: 256 * 1024, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    if (result.error || result.signal) throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", "Windows generation inspection could not complete within the update readiness deadline");
    return { status: result.status, stdout: result.stdout, detail: result.stderr.trim().slice(0, 300) };
  };
  const task = scheduledTaskService(run);
  return {
    async poll(remainingMs: number) {
      if (started) return true;
      if (retained.pin && !retained.pin.exited()) return;
      const lock = await acquireLockAsync(join(paths.state, "service-repair.lock"), { waitMs: remainingMs });
      try {
      if (personStopped(paths)) {
        if (!quiet) console.log("machine daemon: you stopped the background service; it was not started");
        return false;
      }
      const receipt = readReceipt(paths);
      if (!receipt || JSON.stringify(receipt) !== retained.receipt) throw new Error("the Windows daemon installation changed during update");
      checkWindowsRecordedUnit(paths, receipt, task);
      const identity = recordedSourceIdentity(receipt, "scheduled-task", [...daemonArgv(), "daemon", "serve"]);
      if (!identity.same) {
        if (!retained.pin) {
          if (!quiet) console.log(foreignDaemonUpdateReport(identity.installedEntry));
          started = true;
          return false;
        }
        throw new Error("the Windows daemon source names another installation");
      }
      const native = task.inspect(receipt);
      if (!native.present) throw new Error("the Windows daemon task is absent; update did not register it");
      if (native.enabled !== true) {
        if (!retained.pin) {
          if (!quiet) console.log(`machine daemon: ${receipt.unit}: service is disabled; not started`);
          started = true;
          return false;
        }
        throw new Error("the Windows daemon task is absent or disabled; update did not enable it");
      }
      if (native.instances !== 0) { started = true; return true; }
      // startEnabled performs its own fresh source/principal/action/enabled/instance check.
      task.startEnabled(receipt);
      started = true;
      return true;
      } finally { lock.release(); }
    },
    close: closeWindowsGeneration,
  };
}

/** Holds the service that runs now. `start` waits until that process has ended by itself and then starts the next one, as an update by hand
 *  does. Where it does not, the one-minute timer of the service's task still starts it. */
export async function nextWindowsGeneration(paths: DaemonPaths): Promise<{ start(waitMs: number): Promise<void> }> {
  let end = 0;
  const left = () => end - performance.now();
  const lifecycle = await windowsGenerationLifecycle(paths, left, true);
  return {
    async start(waitMs) {
      end = performance.now() + waitMs;
      try { while (left() > 0 && await lifecycle.poll(left()) === undefined) await delay(250); }
      finally { lifecycle.close(); }
    },
  };
}
