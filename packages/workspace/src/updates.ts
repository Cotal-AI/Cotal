import { clearWindowsUpdateAfterManualSuccess } from "./update-windows-state.js";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { mkSecretDir, oneLine, writeSecretFileAtomic, writeSecretFileCreateOnly } from "@cotal-ai/core";
import { homeCotalDir } from "./cotal-home.js";
import { recoveryOwner, recoverySnapshotProblem } from "./update-recovery.js";
import { shellPath } from "./local-record-source.js";
import { readUpdateFallback, supersedesFallback, type UpdateFallback } from "./update-fallback.js";

const workflowUpdatePrefix = "The new Cotal version is waiting for ";
export function workflowUpdateWait(space: string, runId?: string): string {
  const where = `in space ${oneLine(space)}`;
  const inspect = runId === undefined ? "" : `, and you can use \`cotal run show ${runId} --space ${shellPath(oneLine(space))}\` to find an open checkpoint to answer with \`cotal run answer\``;
  return `${workflowUpdatePrefix}${runId === undefined ? "a hosted workflow" : `workflow run ${runId}`} ${where} to finish, which can take days if the run is paused${inspect}.`;
}

export function isWorkflowUpdateWait(reason: string | undefined): reason is `${typeof workflowUpdatePrefix}${string}` {
  return reason?.startsWith(workflowUpdatePrefix) === true;
}

/** Shared CLI and daemon update preferences, independent of telemetry. */
export interface UpdateSettings {
  readonly v: 1;
  readonly auto: boolean;
  readonly notify: boolean;
}

/** Target-issued local update actions. Unknown work never grants restart or stop authority. */
export type UpdateAdmission = {
  readonly hostedSpaces: readonly string[];
} & (
  | { readonly disposition: "restart-empty"; readonly occupied: 0 }
  | { readonly disposition: "retain-hosted"; readonly occupied: null }
  | { readonly disposition: "deferred"; readonly occupied: number | null; readonly reason: string }
  | { readonly disposition: "consent-stop"; readonly occupied: number; readonly inventory: readonly {
    readonly space: string; readonly instanceId: string;
    readonly agents: readonly { readonly name: string; readonly id: string; readonly lifecycleUid: string }[];
  }[] }
);

/** Validate persisted target data before a bound reconcile child consumes it. */
export function validUpdateAdmission(value: unknown): value is UpdateAdmission {
  if (!value || typeof value !== "object") return false;
  const row = value as UpdateAdmission;
  if (!Array.isArray(row.hostedSpaces) || row.hostedSpaces.some(space => typeof space !== "string" || !space)) return false;
  if (row.disposition === "restart-empty") return row.occupied === 0;
  if (row.disposition === "retain-hosted") return row.occupied === null;
  if (row.disposition === "deferred") return (row.occupied === null || Number.isSafeInteger(row.occupied) && row.occupied >= 0) && typeof row.reason === "string" && row.reason.length > 0 && row.reason.length <= 2000;
  return row.disposition === "consent-stop" && Number.isSafeInteger(row.occupied) && row.occupied > 0 && Array.isArray(row.inventory)
    && row.inventory.every(manager => manager && typeof manager.space === "string" && !!manager.space && typeof manager.instanceId === "string" && !!manager.instanceId && Array.isArray(manager.agents)
      && manager.agents.every((agent: { name?: unknown; id?: unknown; lifecycleUid?: unknown }) => agent && [agent.name, agent.id, agent.lifecycleUid].every(field => typeof field === "string" && !!field)))
    && row.inventory.reduce((sum, manager) => sum + manager.agents.length, 0) === row.occupied;
}

/** What a target's reconcile child decided when its retained Managers settled on local proof only. */
export interface RetainedPending {
  readonly id: string;
  /** The owner nonce of the transaction that cut and retained the Managers. */
  readonly transaction: string;
  readonly installation: string;
  readonly target: string;
  readonly cut: unknown;
  readonly pin: unknown;
  /** The line the update printed: the installed version and each Manager verified only locally. */
  readonly line: string;
}

/** A replacement that could not be reconciled must stop unattended updates. */
export interface UpdateRecovery {
  readonly v: 1;
  readonly previous: string;
  readonly target: string;
  readonly installed: string;
  readonly phase: "replacing" | "restoring" | "verified-ready" | "paused";
  readonly owner?: { readonly pid: number; readonly start: string; readonly nonce: string };
  readonly preparedRestart?: boolean;
  /** Admission from the verified staged target, consumed only under the live parent capability. */
  readonly admission?: UpdateAdmission;
  readonly snapshot?: string;
  /** The verified published target is reconciling without using its foreign rollback snapshot. */
  readonly reconcileWithoutSnapshot?: boolean;
  /** Protected execution journal for staged publication. Absent on published in-place records. */
  readonly execution?: string;
  readonly renames?: readonly { readonly from: string; readonly to: string; readonly done: boolean }[];
  /** The one initial-activation reconcile child this transaction started: its random id and the expected cut. A
   *  child takes it only once (consumed), so a retry, resume, repair or watcher child never sees it. */
  readonly initialActivation?: { readonly id: string; readonly cut: unknown; readonly owner: string };
  /** The target settled its retained Managers on local proof only: the record stays paused, with this decision,
   *  until the finisher verifies and clears it. */
  readonly retainedPending?: RetainedPending;
  readonly reason: string;
  readonly recordedAt: string;
}

function readRecord(name: string): unknown {
  try { return JSON.parse(readFileSync(join(homeCotalDir(), name), "utf8")); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function save(name: string, value: unknown): void {
  mkSecretDir(homeCotalDir());
  writeSecretFileAtomic(join(homeCotalDir(), name), `${JSON.stringify(value, null, 2)}\n`);
}

/** Missing preferences use defaults. Explicit preference commands may preserve and reset damaged JSON. */
export function readUpdateSettings(recovered?: (backup: string) => void): UpdateSettings {
  const defaults: UpdateSettings = { v: 1, auto: true, notify: true };
  const path = join(homeCotalDir(), "update-settings.json");
  let contents: Buffer;
  try { contents = readFileSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return defaults;
    throw error;
  }
  let value: unknown;
  try { value = JSON.parse(contents.toString("utf8")); }
  catch (error) { if (!recovered) throw error; }
  const record = value as UpdateSettings;
  if (record && record.v === 1 && typeof record.auto === "boolean" && typeof record.notify === "boolean") return record;
  if (!recovered) throw new Error("invalid update settings in update-settings.json");
  const backup = `${path}.corrupt.${randomBytes(8).toString("hex")}`;
  mkSecretDir(homeCotalDir());
  writeSecretFileCreateOnly(backup, contents);
  save("update-settings.json", defaults);
  recovered(backup);
  return defaults;
}

export function setUpdateSetting(key: "auto" | "notify", enabled: boolean): UpdateSettings {
  const settings = { ...readUpdateSettings(), [key]: enabled };
  save("update-settings.json", settings);
  return settings;
}

/** One atomic publication of the whole update-settings record, for a request that may change several fields. */
export function saveUpdateSettings(settings: UpdateSettings): void {
  save("update-settings.json", { v: 1, auto: settings.auto, notify: settings.notify });
}

/** An unreadable recovery record is an error, never evidence that an install is healthy. */
export function readUpdateRecovery(): UpdateRecovery | undefined {
  const value = readRecord("update-recovery.json");
  if (value === undefined || value === null) return undefined;
  const record = value as UpdateRecovery;
  if (!record || record.v !== 1 || !["replacing", "restoring", "verified-ready", "paused"].includes(record.phase) ||
      ![record.previous, record.target, record.installed, record.reason, record.recordedAt].every(field => typeof field === "string")) throw new Error("invalid update recovery record in update-recovery.json");
  if (record.preparedRestart !== undefined && typeof record.preparedRestart !== "boolean") throw new Error("invalid prepared restart evidence");
  if (record.admission !== undefined && !validUpdateAdmission(record.admission)) throw new Error("invalid target update admission");
  if (record.snapshot !== undefined && typeof record.snapshot !== "string") throw new Error("invalid update snapshot path");
  if (record.reconcileWithoutSnapshot !== undefined && typeof record.reconcileWithoutSnapshot !== "boolean") throw new Error("invalid update snapshot reconciliation mode");
  if (record.execution !== undefined && typeof record.execution !== "string") throw new Error("invalid update execution journal path");
  if (record.renames !== undefined && (!Array.isArray(record.renames) || record.renames.some(entry => !entry || typeof entry.from !== "string" || typeof entry.to !== "string" || typeof entry.done !== "boolean"))) throw new Error("invalid update rename journal");
  if (record.initialActivation !== undefined && (!record.initialActivation || typeof record.initialActivation.id !== "string" || !/^[a-f0-9]{32}$/.test(record.initialActivation.id)
      || typeof record.initialActivation.owner !== "string"))
    throw new Error("invalid initial-activation marker");
  if (record.retainedPending !== undefined && !validRetainedPending(record)) throw new Error("invalid retained update decision");
  if (record.owner && !recoveryOwner(record) && !recoverySnapshotProblem(record)) throw new Error("invalid update transaction owner");
  return record;
}

/** Hand the next reconcile child the initial-activation marker, bound to this transaction: only a record still in
 *  its first replacement ("replacing") is marked. Callers hold the update closure. */
export function markInitialActivation(cut: unknown): string | undefined {
  const record = readUpdateRecovery();
  if (!record || record.phase !== "replacing") return undefined;
  if (!record.owner?.nonce) return undefined;
  const id = randomBytes(16).toString("hex");
  writeUpdateRecovery({ ...record, initialActivation: { id, cut, owner: record.owner.nonce } });
  return id;
}

/** A retained decision is complete and sits only on a paused record. */
function validRetainedPending(record: UpdateRecovery): boolean {
  const pending = record.retainedPending;
  return !!pending && record.phase === "paused" && /^[a-f0-9]{32}$/.test(pending.id)
    && [pending.transaction, pending.installation, pending.target, pending.line].every(field => typeof field === "string" && field.length > 0);
}

/** Record a local-only settlement as the paused retained decision, under the closure whose nonce the caller
 *  holds: only into this transaction's own record, which keeps its snapshot and journal. */
export function recordRetainedPending(closureNonce: string | undefined, pending: RetainedPending): boolean {
  const record = readUpdateRecovery();
  if (!closureNonce || !record || record.owner?.nonce !== closureNonce || pending.transaction !== closureNonce) return false;
  const { initialActivation: _spent, ...rest } = record;
  writeUpdateRecovery({ ...rest, installed: pending.target, phase: "paused", reason: "the retained Managers settled on local proof only", retainedPending: pending });
  return true;
}

/** Replace the exact standing record with its successor in one write, under the closure whose nonce the caller
 *  holds: the successor stands only if the record on disk is still `standing`, byte for byte; otherwise nothing is
 *  written. Not defined yet. */
export function replaceUpdateRecovery(_closureNonce: string | undefined, _standing: UpdateRecovery, _successor: Omit<UpdateRecovery, "v" | "recordedAt">): boolean {
  return false;
}

/** Remove the marker, spent or not: the parent's first child has returned, so no later child may take it. */
export function dropInitialActivation(): void {
  const record = readUpdateRecovery();
  if (!record?.initialActivation) return;
  const { initialActivation: _dropped, ...rest } = record;
  writeUpdateRecovery(rest);
}

/** Take the initial-activation marker, if it is this transaction's and the record has not moved to a restore; it is
 *  removed from the record in the same write, so a retry, resume, repair or watcher child never sees it. */
export function takeInitialActivation(): { id: string; cut: unknown } | undefined {
  const record = readUpdateRecovery();
  const marker = record?.initialActivation;
  if (!record || !marker) return undefined;
  const { initialActivation: _taken, ...rest } = record;
  writeUpdateRecovery(rest);
  // Only the transaction that wrote it may use it, before any restore: its own bound child writes the verified
  // revision just before its wait. A resume rewrites the owner; a restore moves the phase on. Any other reader just
  // removes it.
  if ((record.phase !== "replacing" && record.phase !== "verified-ready") || !marker.owner || marker.owner !== record.owner?.nonce) return undefined;
  return { id: marker.id, cut: marker.cut };
}

/** The last recovery record this process wrote, as written. */
let lastWritten: string | undefined;

export function writeUpdateRecovery(record: Omit<UpdateRecovery, "v" | "recordedAt">): void {
  const written = { ...record, v: 1, recordedAt: new Date().toISOString() };
  save("update-recovery.json", written);
  lastWritten = JSON.stringify(readRecord("update-recovery.json"));
}

/** Whether the recovery record on disk is still the one this process last wrote, under the closure whose nonce
 *  the caller holds (undefined when it holds none). Callers hold the update closure, the lock every writer of this
 *  record takes, so no other transaction can change it between this check and the step that follows. */
export function ownsUpdateRecovery(closureNonce: string | undefined): boolean {
  if (!closureNonce || lastWritten === undefined) return false;
  const record = readRecord("update-recovery.json");
  return JSON.stringify(record) === lastWritten && (record as UpdateRecovery | undefined)?.owner?.nonce === closureNonce;
}

export const waitingRestore = "The restore is waiting for the Manager to become idle. It will finish on the next automatic update or daemon start.";

export function isWaitingRestore(record: UpdateRecovery | undefined): boolean {
  return record?.phase === "restoring" && record.installed === record.previous && record.reason === waitingRestore;
}

/** The fact that this release did not start here and Cotal went back, when it is the release being installed. */
export function fallbackOf(version: string): UpdateFallback | undefined {
  try {
    const fallback = readUpdateFallback((readRecord("update-attempt.json") as { fallback?: unknown } | undefined)?.fallback);
    return fallback?.version === version ? fallback : undefined;
  } catch { return undefined; }
}

/** Every writer of update-attempt.json keeps the fallback fact the bootstrap recorded, until a release at least
 *  as new as the one that did not start has been installed successfully, and the timing of the last update. */
function saveAttempt(value: Record<string, unknown>, installed?: string): void {
  const previous = readRecord("update-attempt.json") as { fallback?: unknown; lastAttemptTiming?: unknown } | undefined;
  const fallback = readUpdateFallback(previous?.fallback);
  const kept = fallback && !(installed !== undefined && supersedesFallback(installed, fallback)) ? { fallback } : {};
  const timing = previous?.lastAttemptTiming === undefined ? {} : { lastAttemptTiming: previous.lastAttemptTiming };
  save("update-attempt.json", { ...value, ...kept, ...timing });
}

/** A rollback needs a retry even when the failed installation was started manually. */
export function scheduleWaitingRestore(target: string): void {
  const previous = readRecord("update-attempt.json") as { version?: string; failures?: number } | undefined;
  saveAttempt({ version: target, failures: previous?.version === target ? previous.failures ?? 0 : 0, result: waitingRestore, next: Date.now() + 60_000 });
}

/** Record completion from the updater itself, which can outlive the daemon generation. */
export function recordUpdateCompletion(version: string, result: string, success: boolean): void {
  const previous = readRecord("update-attempt.json") as { failures?: number } | undefined;
  const automatic = process.env.COTAL_AUTO_UPDATE === "1";
  if (success && !automatic && process.platform === "win32") clearWindowsUpdateAfterManualSuccess();
  saveAttempt({ version, failures: success || !automatic ? 0 : previous?.failures ?? 1, result, next: Date.now() + (success ? 86400_000 : 3600_000) }, success ? version : undefined);
}

/** Count an automatic attempt only after replacement begins. */
export function recordUpdateReplacement(version: string): void {
  if (process.env.COTAL_AUTO_UPDATE !== "1") return;
  const previous = readRecord("update-attempt.json") as { version?: string; failures?: number } | undefined;
  saveAttempt({ version, failures: (previous?.version === version ? previous.failures ?? 0 : 0) + 1, result: `updating to ${version}`, next: Date.now() + 3600_000 });
}

/** Record an automatic attempt that did not begin replacement. Refund a resolution-only install refusal. */
export function recordUpdateDeferral(version: string, reason: string, registry = false, refundReplacement = false): void {
  if (process.env.COTAL_AUTO_UPDATE !== "1") return;
  const previous = readRecord("update-attempt.json") as { version?: string; failures?: number } | undefined;
  const failures = previous?.version === version ? previous.failures ?? 0 : 0;
  saveAttempt({ version, failures: Math.max(0, failures - (refundReplacement ? 1 : 0)), deferred: reason, result: reason, next: Date.now() + (registry ? 3600_000 : 60_000) });
}

/** Schedule the release that was actually observed, with no failures carried over from another release. */
export function recordUpdateReleaseHold(version: string, next: number): void {
  const previous = readRecord("update-attempt.json") as { version?: string; failures?: number } | undefined;
  saveAttempt({ version, failures: previous?.version === version ? previous.failures ?? 0 : 0, result: "waiting for release hold", next });
}

/** Record an automatic attempt this account cannot make. No retry is scheduled until a successful manual update records a new result. */
export function recordUpdateRefusal(version: string, reason: string): void {
  if (process.env.COTAL_AUTO_UPDATE !== "1") return;
  const previous = readRecord("update-attempt.json") as { failures?: number } | undefined;
  saveAttempt({ version, failures: previous?.failures ?? 0, result: reason, next: Number.MAX_SAFE_INTEGER });
}

/** Keep a tombstone so completion is an atomic write, rather than an unlink race. */
export function clearUpdateRecovery(): void { save("update-recovery.json", null); }

/** Clear the recovery record only when it is still `expected`, the record this transaction last wrote.
 *  Returns whether it cleared. */
export function clearOwnUpdateRecovery(expected: UpdateRecovery): boolean {
  if (JSON.stringify(readRecord("update-recovery.json")) !== JSON.stringify(expected)) return false;
  clearUpdateRecovery();
  lastWritten = undefined;
  return true;
}
