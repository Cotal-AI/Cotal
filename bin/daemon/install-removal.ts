import { lstatSync, rmSync } from "node:fs";
import { join } from "node:path";
import { writeSecretFileCreateOnly } from "@cotal-ai/core/secret-fs";
import { acquireLockAsync } from "@cotal-ai/core/advisory-lock";
import { submitSystemdUnitRegistration, systemdUserUnitDirectory } from "@cotal-ai/cli/service-systemd";
import { CommandFailure, readLocalRecordSource } from "@cotal-ai/workspace/local-observation";
import { openVerified } from "./client.js";
import { daemonUserServiceEnv, EndpointRefusal, type DaemonPaths } from "./endpoint.js";
import { excludeLifetime } from "./lifetime.js";
import { nativeRun } from "./install-native-run.js";
import { readReceipt, unitReceiptFile } from "./install-receipt.js";
import { sourceDigest } from "./service-repair.js";
import type { UnitReceipt } from "./install.js";

type State = { readonly state: string };
/** The removal journal: present from before the unit file is removed until the removal has finished. */
export const serviceRemovalJournal = (paths: State) => join(paths.state, "service-removal.json");

export function recordServiceRemoval(paths: State, receipt: UnitReceipt): void {
  writeSecretFileCreateOnly(serviceRemovalJournal(paths), JSON.stringify({ v: 1, receipt }));
}

export function discardServiceRemoval(paths: State): void {
  rmSync(serviceRemovalJournal(paths), { force: true });
}

export function pendingServiceRemoval(paths: State): { receipt: UnitReceipt; digest: string } | undefined {
  if (process.platform !== "linux") return undefined;
  const bytes = readLocalRecordSource(serviceRemovalJournal(paths), 64 * 1024, true);
  if (!bytes) return undefined;
  const intent = JSON.parse(bytes.toString("utf8")) as { v?: number; receipt?: UnitReceipt } | null;
  const receipt = intent?.receipt;
  if (intent?.v !== 1 || receipt?.v !== 1 || (receipt.mechanism ?? "systemd-user") !== "systemd-user" ||
      typeof receipt.unit !== "string" || typeof receipt.unitPath !== "string" || typeof receipt.installedAt !== "string" ||
      typeof receipt.unitSha256 !== "string" || !/^[a-f0-9]{64}$/.test(receipt.unitSha256)) throw new CommandFailure("refused", "CONFLICT", "The unfinished removal could not be verified. Nothing was changed.");
  return { receipt, digest: sourceDigest(bytes.toString("utf8")) };
}

export function finishServiceRemoval(paths: State, receipt: UnitReceipt, reload: () => void): void {
  const observed = readReceipt(paths);
  if ((observed && JSON.stringify(observed) !== JSON.stringify(receipt)) || lstatSync(receipt.unitPath, { throwIfNoEntry: false }))
    throw new CommandFailure("refused", "CONFLICT", "The background service changed during removal. Nothing was changed.");
  if (observed) {
    reload();
    rmSync(unitReceiptFile(paths));
  }
  discardServiceRemoval(paths);
}

export function planInterruptedRemoval(paths: State, home: string | undefined, unit: string) {
  if (process.platform !== "linux") return undefined;
  const intent = pendingServiceRemoval(paths);
  if (!intent) return undefined;
  const { receipt } = intent;
  if ((receipt.mechanism ?? "systemd-user") !== "systemd-user" || receipt.daemonHome !== home || receipt.unit !== unit || receipt.unitPath !== join(systemdUserUnitDirectory(daemonUserServiceEnv()), unit)) {
    throw new CommandFailure("refused", "CONFLICT", "The unfinished removal belongs to another background service. Nothing was changed.");
  }
  return intent;
}

export async function resumeInterruptedRemoval(paths: DaemonPaths, home: string | undefined, unit: string, validateSource: () => UnitReceipt, clearStop: () => void, expected?: string): Promise<void> {
  if (expected === undefined && !planInterruptedRemoval(paths, home, unit)) return;
  const lock = await acquireLockAsync(join(paths.state, "service-repair.lock"));
  try {
    const intent = planInterruptedRemoval(paths, home, unit);
    if (expected !== undefined && intent?.digest !== expected)
      throw new CommandFailure("refused", "CONFLICT", "The background service changed since Repair checked it. Nothing was changed.", { native: { code: "PLAN_CHANGED" } });
    if (!intent) return;
    const { receipt } = intent;
    const exclusion = excludeLifetime(paths.lock);
    try {
      try { const peer = await openVerified({ paths }); peer.destroy(); throw new CommandFailure("refused", "CONFLICT", "A background service still answers. Nothing was changed."); }
      catch (error) { if (!(error instanceof EndpointRefusal && error.code === "NOT_RUNNING")) throw error; }
      if (lstatSync(receipt.unitPath, { throwIfNoEntry: false })) {
        if (JSON.stringify(validateSource()) !== JSON.stringify(receipt)) throw new CommandFailure("refused", "CONFLICT", "The background service changed during removal. Nothing was changed.");
        // No definition was deleted. Keep the verified installation for Setup to start.
        discardServiceRemoval(paths);
        return;
      }
      finishServiceRemoval(paths, receipt, () => {
        const env = daemonUserServiceEnv();
        submitSystemdUnitRegistration("reload", receipt.unit, env);
        const native = nativeRun("systemctl", ["--user", "--no-pager", "show", receipt.unit, "--property=LoadState", "--value"], env, 3000);
        if (native.status !== 0 || native.stdout.trim() !== "not-found")
          throw new CommandFailure("refused", "CONFLICT", "The background service was not confirmed removed. Its record was kept.");
      });
      clearStop();
    } finally { exclusion.release(); }
  } finally { lock.release(); }
}
