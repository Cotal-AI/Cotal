import { rmSync } from "node:fs";
import { join } from "node:path";
import { writeSecretFileAtomic } from "@cotal-ai/core/secret-fs";
import { acquireLockAsync } from "@cotal-ai/core/advisory-lock";
import { CommandFailure, readLocalRecordSource } from "@cotal-ai/workspace/local-observation";
import { checkDir } from "./endpoint.js";
import { assertSystemdSource } from "@cotal-ai/cli/service-systemd-files";
import { submitSystemdUnitRegistration } from "@cotal-ai/cli/service-systemd";
import type { UnitReceipt } from "./install.js";
import { readReceipt, writeReceipt } from "./install-receipt.js";
import { assertServiceRepairPair, sourceDigest, validServiceRepairPair, type ServiceRepairPair } from "./service-repair.js";

export const sourceEditFile = (state: string) => join(state, "service-source-edit.json");
interface SourceEdit extends ServiceRepairPair { readonly v: 1 }

export function readSourceEdit(state: string, platform = process.platform): SourceEdit | undefined {
  if (platform !== "linux" && platform !== "darwin") return undefined;
  const bytes = readLocalRecordSource(sourceEditFile(state), 256 * 1024, true);
  if (!bytes) return undefined;
  const edit = JSON.parse(bytes.toString("utf8")) as SourceEdit;
  if (!edit || edit.v !== 1 || !validServiceRepairPair(edit)) throw new CommandFailure("refused", "CONFLICT", "The unfinished background service change could not be verified. Nothing was changed.");
  return edit;
}

export const sourceEditKey = (edit: SourceEdit): string => sourceDigest(JSON.stringify(edit));

type State = { readonly state: string };

export function pendingServiceSourceEdit(paths: State): string | undefined {
  const intent = readSourceEdit(paths.state);
  return intent && sourceEditKey(intent);
}

export async function resumeSourceEditLocked(paths: State, run: () => void, expected?: string): Promise<void> {
  if (process.platform !== "linux" && process.platform !== "darwin") return;
  if (expected === undefined && !readSourceEdit(paths.state)) return;
  checkDir(paths.state);
  const lock = await acquireLockAsync(join(paths.state, "service-repair.lock"));
  try { run(); }
  finally { lock.release(); }
}

export function publishSourceEdit(paths: State, receipt: UnitReceipt, previousSource: string, nextSource: string, env?: NodeJS.ProcessEnv, platform = process.platform): void {
  const intent: SourceEdit = { v: 1, receipt, previousSource, nextSource };
  const encoded = `${JSON.stringify(intent)}\n`;
  if ((platform !== "linux" && platform !== "darwin") ||
      (receipt.mechanism ?? "systemd-user") !== (platform === "darwin" ? "launchd-agent" : "systemd-user") ||
      !validServiceRepairPair(intent) || Buffer.byteLength(nextSource) > 64 * 1024 || Buffer.byteLength(encoded) > 256 * 1024)
    throw new CommandFailure("refused", "CONFLICT", "The new background service definition could not be verified. Nothing was changed.");
  writeSecretFileAtomic(sourceEditFile(paths.state), encoded);
  writeSecretFileAtomic(receipt.unitPath, nextSource);
  const next = { ...receipt, unitSha256: sourceDigest(nextSource) };
  assertSystemdSource(next.unitPath, next.unitSha256);
  writeReceipt(paths, next);
  if (platform === "linux") submitSystemdUnitRegistration("reload", receipt.unit, env);
  rmSync(sourceEditFile(paths.state));
}

/** Finish an already-published source; never apply an edit interrupted before publication. */
export function finishSourceEdit(paths: State, home: string | undefined, expected: string | undefined, confirmSource: (receipt: UnitReceipt) => void, confirmRegistration: (receipt: UnitReceipt) => void, platform = process.platform): void {
  const intent = readSourceEdit(paths.state, platform);
  if (expected !== undefined && (!intent || sourceEditKey(intent) !== expected))
    throw new CommandFailure("refused", "CONFLICT", "The background service changed since Repair checked it. Nothing was changed.", { native: { code: "PLAN_CHANGED" } });
  if (!intent) return;
  if (intent.receipt.daemonHome !== home || (intent.receipt.mechanism ?? "systemd-user") !== (platform === "darwin" ? "launchd-agent" : "systemd-user"))
    throw new CommandFailure("refused", "CONFLICT", "The unfinished service change belongs to another installation. Nothing was changed.");
  const receipt = readReceipt(paths);
  if (!receipt || receipt.unitPath !== intent.receipt.unitPath) throw new CommandFailure("refused", "CONFLICT", "The background service record changed during recovery. Nothing was changed.");
  const source = readLocalRecordSource(receipt.unitPath, 64 * 1024, true)?.toString("utf8");
  if (source === undefined) throw new CommandFailure("refused", "CONFLICT", "The background service definition could not be verified. Nothing was changed.");
  assertServiceRepairPair(intent, receipt, source);
  const matching = { ...receipt, unitSha256: sourceDigest(source) };
  confirmSource(matching);
  if (receipt.unitSha256 !== matching.unitSha256) writeReceipt(paths, matching);
  if (source !== intent.previousSource) confirmRegistration(matching);
  rmSync(sourceEditFile(paths.state));
}
