import { clearWindowsUpdateAfterManualSuccess } from "./update-windows-state.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { hasDuplicateNames, oneLine, writeSecretFileAtomic } from "@cotal-ai/core";
import { keepPrivateDir } from "./private-dir.js";
import { homeCotalDir } from "./cotal-home.js";
import { recoveryOwner, recoverySnapshotProblem } from "./update-recovery.js";
import { readLocalRecordSource, shellPath } from "./local-record-source.js";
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

/** The background service was already down before the update, so its start doesn't decide whether the update is kept. The new version starts it as its last step. */
export interface ServiceDown {
  /** Digest of the service definition that this was read for. */
  readonly unitSha256: string;
  /** The updater reads `left` when the new version has ended. */
  readonly parentReports?: true;
  /** Set by the new version when something is left to do for the service. */
  readonly left?: true;
}

/** Target-issued local update actions. Unknown work never grants restart or stop authority. */
export type UpdateAdmission = {
  readonly hostedSpaces: readonly string[];
} & (
  | { readonly disposition: "restart-empty"; readonly occupied: 0 }
  | { readonly disposition: "retain-hosted"; readonly occupied: null }
  | { readonly disposition: "deferred"; readonly occupied: number | null; readonly reason: string; readonly serviceDown?: ServiceDown }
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
  if (row.disposition === "deferred") return (row.occupied === null || Number.isSafeInteger(row.occupied) && row.occupied >= 0) && typeof row.reason === "string" && row.reason.length > 0 && row.reason.length <= 2000
    && (row.serviceDown === undefined || /^[a-f0-9]{64}$/.test(row.serviceDown?.unitSha256 ?? ""));
  return row.disposition === "consent-stop" && Number.isSafeInteger(row.occupied) && row.occupied > 0 && Array.isArray(row.inventory)
    && row.inventory.every(manager => manager && typeof manager.space === "string" && !!manager.space && typeof manager.instanceId === "string" && !!manager.instanceId && Array.isArray(manager.agents)
      && manager.agents.every((agent: { name?: unknown; id?: unknown; lifecycleUid?: unknown }) => agent && [agent.name, agent.id, agent.lifecycleUid].every(field => typeof field === "string" && !!field)))
    && row.inventory.reduce((sum, manager) => sum + manager.agents.length, 0) === row.occupied;
}

/** A replacement that could not be reconciled must stop unattended updates. */
export interface UpdateRecovery {
  readonly v: 1;
  readonly previous: string;
  readonly target: string;
  readonly installed: string;
  readonly phase: "replacing" | "restoring" | "verified-ready" | "paused";
  readonly owner?: { readonly pid: number; readonly start: string; readonly nonce: string; readonly darwinStartMs?: number };
  readonly preparedRestart?: boolean;
  /** Admission from the verified staged target, consumed only under the live parent capability. */
  readonly admission?: UpdateAdmission;
  readonly snapshot?: string;
  /** The verified published target is reconciling without using its foreign rollback snapshot. */
  readonly reconcileWithoutSnapshot?: boolean;
  /** Protected execution journal for staged publication. Absent on published in-place records. */
  readonly execution?: string;
  readonly renames?: readonly { readonly from: string; readonly to: string; readonly done: boolean }[];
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
  keepPrivateDir(homeCotalDir());
  writeSecretFileAtomic(join(homeCotalDir(), name), `${JSON.stringify(value, null, 2)}\n`);
}

/** The largest recovery record any reader accepts: a compatibility ceiling shared by every reader of the file, so that a record an earlier
 *  release wrote, with a child's whole output in its reason, still reads. It is not a proven maximum for such files. The writer keeps records far
 *  smaller (see {@link boundedUpdateReason}) and refuses to start a step whose record would pass this ({@link assertUpdateRecoveryFits}). */
export const UPDATE_RECOVERY_LIMIT = 8 * 1024 * 1024;

/** The sentence a person reads when a recovery record would be too large to save. */
export const updateRecordTooLarge = "The recovery record for this step would be too large to save, so Cotal left everything as it was.";

/** Thrown, before anything is changed, when the record a step needs would pass {@link UPDATE_RECOVERY_LIMIT}. The text carries no path and no command. */
export class UpdateRecordTooLarge extends Error {
  constructor() { super(updateRecordTooLarge); this.name = "UpdateRecordTooLarge"; }
}

/** The bytes a record occupies on disk once written: the whole record, as `save` serialises it, with every escape counted. */
function serializedRecordBytes(record: Omit<UpdateRecovery, "v" | "recordedAt">): number {
  return Buffer.byteLength(`${JSON.stringify({ ...record, reason: boundedUpdateReason(record.reason), v: 1, recordedAt: new Date(0).toISOString() }, null, 2)}\n`);
}

/** Refuses with {@link UpdateRecordTooLarge} when the record, as it will be written, passes the limit. A caller that is about to take an
 *  irreversible step calls this with the largest record the step will write, so the step is not started when a later write could not be made.
 *  Nothing is written and the last record on disk stays as it is. */
export function assertUpdateRecoveryFits(record: Omit<UpdateRecovery, "v" | "recordedAt">): void {
  if (serializedRecordBytes(record) > UPDATE_RECOVERY_LIMIT) throw new UpdateRecordTooLarge();
}

/** The one sentence a person reads for a recovery record Cotal cannot verify. */
export const unverifiedUpdateRecord = "Cotal couldn't verify the last update. The update record is still saved.";

/** What the recovery record is: absent or a null tombstone, valid, read securely but malformed, a version or
 *  phase this release does not know, or not safely readable. */
export type UpdateRecoveryState =
  | { readonly kind: "none" }
  | { readonly kind: "valid"; readonly record: UpdateRecovery }
  | { readonly kind: "malformed" }
  | { readonly kind: "unsupported" }
  | { readonly kind: "unreadable" };

export function isDamagedUpdateRecord(state: UpdateRecoveryState): state is { readonly kind: "malformed" | "unsupported" | "unreadable" } {
  return state.kind === "malformed" || state.kind === "unsupported" || state.kind === "unreadable";
}

/** An unreadable recovery record is an error, never evidence that an install is healthy. The strict reader
 *  and {@link readUpdateRecoveryState} classify the same bytes the same way; this one refuses every class but
 *  absent and valid, with the one sentence. */
export function readUpdateRecovery(): UpdateRecovery | undefined {
  const state = readUpdateRecoveryState();
  if (state.kind === "valid") return state.record;
  if (state.kind === "none") return undefined;
  throw new Error(unverifiedUpdateRecord);
}

/** Classifies the record without throwing and without changing it. A caller that must not stop on a damaged
 *  record uses this; it never treats damage as the absence of a record.
 *
 *  On POSIX the file is read as a regular file, owned by this account, with no group or other access, bounded by
 *  {@link UPDATE_RECOVERY_LIMIT}, without following a link: anything else is unreadable. The Windows model
 *  checks neither owner nor mode and does not refuse a link (see `readLocalRecordSource`), so a record there
 *  is classified by its bytes alone. */
export function readUpdateRecoveryState(): UpdateRecoveryState {
  let bytes: Buffer | undefined;
  try { bytes = readLocalRecordSource(join(homeCotalDir(), "update-recovery.json"), UPDATE_RECOVERY_LIMIT, true); }
  catch { return { kind: "unreadable" }; }
  if (bytes === undefined) return { kind: "none" };
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { return { kind: "malformed" }; }
  try {
    const value: unknown = JSON.parse(text);
    if (value === null) return { kind: "none" };
    if (hasDuplicateNames(text).duplicate) return { kind: "malformed" };
    if (unsupportedRecord(value)) return { kind: "unsupported" };
    const record = checkedUpdateRecovery(value);
    return record === undefined ? { kind: "none" } : { kind: "valid", record };
  } catch { return { kind: "malformed" }; }
}

const KNOWN_PHASES: readonly string[] = ["replacing", "restoring", "verified-ready", "paused"];

/** A record of another version, or of a phase this release does not know. It is not repaired by a release that cannot read it. */
function unsupportedRecord(value: unknown): boolean {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as { v?: unknown; phase?: unknown };
  if (typeof row.v === "number" && row.v !== 1) return true;
  return row.v === 1 && typeof row.phase === "string" && !KNOWN_PHASES.includes(row.phase);
}

const REASON_LIMIT_BYTES = 8192;
const REASON_GAP = "\n[...]\n";

/** The bytes a text occupies inside a JSON string, quotes excluded: its UTF-8 length with every escape counted. */
const serializedBytes = (text: string): number => Buffer.byteLength(JSON.stringify(text)) - 2;

/** What each kept end may take once serialized: half of what the limit leaves after the gap line. */
const REASON_END_BYTES = (REASON_LIMIT_BYTES - serializedBytes(REASON_GAP)) >> 1;
/** The most bytes one UTF-16 unit takes in a JSON string: a control character or a lone surrogate is written as six. */
const MOST_BYTES_PER_UNIT = 6;

const splitsPair = (text: string, at: number): boolean => at > 0 && at < text.length && (text.charCodeAt(at - 1) & 0xfc00) === 0xd800 && (text.charCodeAt(at) & 0xfc00) === 0xdc00;

/** The largest cut `end` of the text's start such that text.slice(0, end) serializes within REASON_END_BYTES, never inside a surrogate pair. Every unit
 *  takes at least one byte, so the cut is at most REASON_END_BYTES units in, and the search reads slices of at most that many units. */
function headEnd(text: string): number {
  const snap = (end: number): number => (splitsPair(text, end) ? end - 1 : end);
  let low = 0, high = Math.min(text.length, REASON_END_BYTES);
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (serializedBytes(text.slice(0, snap(middle))) <= REASON_END_BYTES) low = middle; else high = middle - 1;
  }
  return snap(low);
}

/** The smallest cut `start` such that text.slice(start) serializes within REASON_END_BYTES, never inside a surrogate pair. */
function tailStart(text: string): number {
  const snap = (start: number): number => (splitsPair(text, start) ? start + 1 : start);
  let low = 0, high = Math.min(text.length, REASON_END_BYTES);
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (serializedBytes(text.slice(snap(text.length - middle))) <= REASON_END_BYTES) low = middle; else high = middle - 1;
  }
  return snap(text.length - low);
}

/** The reason a record stores, at most 8 KiB as it is written: a longer text keeps its first and its last part, cut on code-point boundaries, with
 *  one line holding [...] between them. The measure is the serialized one, so a text of quotes, backslashes and control characters, which JSON
 *  writes as two to six bytes each, is cut sooner than a plain one. A child's whole output can be many times larger than the reader bound, and it
 *  is printed to the person at the time, so the stored copy is the only one bounded. A text at or under the limit is returned as it is.
 *
 *  The cost does not grow with the text. A text of more than 8192 units serializes past the limit whatever it holds, so it is cut without being
 *  measured, and the two ends are found by a binary search over at most 4091 units each. */
export function boundedUpdateReason(text: string): string {
  if (text.length * MOST_BYTES_PER_UNIT <= REASON_LIMIT_BYTES) return text;
  if (text.length <= REASON_LIMIT_BYTES && serializedBytes(text) <= REASON_LIMIT_BYTES) return text;
  const head = headEnd(text);
  return `${text.slice(0, head)}${REASON_GAP}${text.slice(Math.max(head, tailStart(text)))}`;
}

function checkedUpdateRecovery(value: unknown): UpdateRecovery | undefined {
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
  if (record.owner && !recoveryOwner(record) && !recoverySnapshotProblem(record)) throw new Error("invalid update transaction owner");
  return record;
}

/** Writes the record, which must fit {@link UPDATE_RECOVERY_LIMIT}: the check comes before the write, so a record that does not fit leaves the one on disk. */
export function writeUpdateRecovery(record: Omit<UpdateRecovery, "v" | "recordedAt">): void {
  assertUpdateRecoveryFits(record);
  save("update-recovery.json", { ...record, reason: boundedUpdateReason(record.reason), v: 1, recordedAt: new Date().toISOString() });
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
export function recordUpdateDeferral(version: string, reason: string, registry = false, refundReplacement = false, checkRefusal?: string): void {
  if (process.env.COTAL_AUTO_UPDATE !== "1") return;
  const previous = readRecord("update-attempt.json") as { version?: string; failures?: number } | undefined;
  const failures = previous?.version === version ? previous.failures ?? 0 : 0;
  saveAttempt({ version, failures: Math.max(0, failures - (refundReplacement ? 1 : 0)), deferred: reason, result: reason, ...(checkRefusal ? { checkRefusal } : {}), next: Date.now() + (registry ? 3600_000 : 60_000) });
}

export const updaterEndedBeforeCompleting = "Automatic updater ended before completing";

type AttemptFields = { version?: string; failures?: number; result?: string; next?: number; deferred?: string };
const readAttempt = (): AttemptFields | undefined => {
  try { return readRecord("update-attempt.json") as AttemptFields | undefined; } catch { return undefined; }
};
const outcomeOf = ({ version, failures, result, next, deferred }: AttemptFields) => JSON.stringify({ version, failures, result, next, deferred });
let startWait: string | undefined;

/** The deferral an automatic update writes when its checks begin. It is the sixty second wait a stop that records nothing
 *  keeps, and the update remembers it so its boundary can tell this record from one a stop wrote. */
export function recordUpdateStartWait(version: string): void {
  if (process.env.COTAL_AUTO_UPDATE !== "1") return;
  recordUpdateDeferral(version, "waiting for update preflight");
  const written = readAttempt();
  startWait = written && outcomeOf(written);
}

/** Start an automatic attempt's accounting. The returned function counts an attempt that ended with a failure, stood
 *  until a person acts and left the record as the scheduler wrote it or as the update's start wrote it. It is counted
 *  once, under the release the scheduler targeted. Any other end changes nothing. An attempt that recorded a deferral,
 *  a failure or a result is left as it recorded it. */
export function countUnrecordedFailure(): (failed: boolean, standing: boolean, reason?: string) => void {
  if (process.env.COTAL_AUTO_UPDATE !== "1") return () => {};
  const before = readAttempt();
  startWait = undefined;
  return (failed, standing, reason) => {
    const after = readAttempt();
    if (!failed || !standing || !before || !after) return;
    const now = outcomeOf(after);
    if (now !== outcomeOf(before) && now !== startWait) return;
    // This runs in an update's failure path and never throws. A count that is not a safe integer at or above 0 is left as it is, with nothing written.
    const earlier = before.failures ?? 0;
    if (!Number.isSafeInteger(earlier) || earlier < 0) return;
    const failures = earlier + 1;
    if (!Number.isSafeInteger(failures)) return;
    saveAttempt({ version: before.version, failures, result: updaterEndedBeforeCompleting, ...(reason ? { checkRefusal: reason } : {}), next: Date.now() + (failures >= 2 ? 86400_000 : 3600_000) });
  };
}

/** Schedule the release that was actually observed, with no failures carried over from another release. */
export function recordUpdateReleaseHold(version: string, next: number): void {
  const previous = readRecord("update-attempt.json") as { version?: string; failures?: number } | undefined;
  saveAttempt({ version, failures: previous?.version === version ? previous.failures ?? 0 : 0, result: "waiting for release hold", next });
}

/** Record an automatic attempt this account cannot make. It counts no failure and is tried again in an hour, so a refusal the person has since cleared does not stay. */
export function recordUpdateRefusal(version: string, reason: string): void {
  if (process.env.COTAL_AUTO_UPDATE !== "1") return;
  const previous = readRecord("update-attempt.json") as { failures?: number } | undefined;
  saveAttempt({ version, failures: previous?.failures ?? 0, deferred: reason, result: reason, next: Date.now() + 3600_000 });
}

/** Keep a tombstone so completion is an atomic write, rather than an unlink race. */
export function clearUpdateRecovery(): void { save("update-recovery.json", null); }
