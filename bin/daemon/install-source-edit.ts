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
export const UNFINISHED_MOVE = "A move of the background service to another copy of Cotal didn't finish. Run Repair to finish or undo it.";
export interface RetainedManagerIdentity {
  readonly space: string;
  readonly unit: string;
  readonly pid: number;
  readonly birth: string;
  readonly instance: string;
}
export interface RetainedSourceMove {
  readonly oldPid: number;
  readonly oldBirth: string;
  readonly oldVersion: string;
  readonly nextVersion: string;
  readonly managers: readonly RetainedManagerIdentity[];
  readonly phase: "publishing" | "commit-pending" | "committed" | "restoring";
}
export interface SourceEdit extends ServiceRepairPair { readonly v: 1; readonly retainedMove?: RetainedSourceMove }

/** Kernel start ticks on Linux, seconds and microseconds on macOS, the creation time on Windows. */
const BIRTH = /^\d+(?:\.\d{6})?$/;

function validRetainedMove(value: RetainedSourceMove): boolean {
  return Number.isSafeInteger(value.oldPid) && value.oldPid > 0 && typeof value.oldBirth === "string" && BIRTH.test(value.oldBirth)
    && typeof value.oldVersion === "string" && typeof value.nextVersion === "string"
    && ["publishing", "commit-pending", "committed", "restoring"].includes(value.phase)
    && Array.isArray(value.managers) && value.managers.length <= 256 && new Set(value.managers.map(row => row?.space)).size === value.managers.length
    && value.managers.every(row => row && typeof row.space === "string" && /^(?:cotal-manager-[a-f0-9-]+(?:\.service)?|ai\.cotal\.manager\.[a-f0-9]{64})$/.test(row.unit)
      && Number.isSafeInteger(row.pid) && row.pid > 0 && typeof row.birth === "string" && BIRTH.test(row.birth)
      && typeof row.instance === "string" && row.instance.length > 0);
}

export function readSourceEdit(state: string, platform = process.platform): SourceEdit | undefined {
  if (platform !== "linux" && platform !== "darwin" && platform !== "win32") return undefined;
  const bytes = readLocalRecordSource(sourceEditFile(state), 256 * 1024, true);
  if (!bytes) return undefined;
  const edit = JSON.parse(bytes.toString("utf8")) as SourceEdit;
  if (!edit || edit.v !== 1 || !validServiceRepairPair(edit) || (platform === "win32" && !edit.retainedMove) || (edit.retainedMove !== undefined && (!edit.retainedMove || !validRetainedMove(edit.retainedMove))))
    throw new CommandFailure("refused", "CONFLICT", "The unfinished background service change could not be verified. Nothing was changed.");
  return edit;
}

export const sourceEditKey = (edit: SourceEdit): string => sourceDigest(JSON.stringify(edit));

type State = { readonly state: string };

export function writeRetainedSourceEdit(paths: State, intent: SourceEdit): void {
  const encoded = `${JSON.stringify(intent)}\n`;
  if (!intent.retainedMove || !validRetainedMove(intent.retainedMove) || !validServiceRepairPair(intent) || Buffer.byteLength(encoded) > 256 * 1024)
    throw new Error("The background service move record could not be verified.");
  writeSecretFileAtomic(sourceEditFile(paths.state), encoded);
}

export function pendingServiceSourceEdit(paths: State): string | undefined {
  const intent = readSourceEdit(paths.state);
  return intent && sourceEditKey(intent);
}

export async function resumeSourceEditLocked<T>(paths: State, run: () => T | Promise<T>, expected?: string): Promise<T | undefined> {
  if (process.platform !== "linux" && process.platform !== "darwin" && process.platform !== "win32") return;
  if (expected === undefined && !readSourceEdit(paths.state)) return;
  checkDir(paths.state);
  const lock = await acquireLockAsync(join(paths.state, "service-repair.lock"));
  try { return await run(); }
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
  if (intent.retainedMove) throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", UNFINISHED_MOVE);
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
