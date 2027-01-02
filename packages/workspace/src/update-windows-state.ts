import { randomBytes } from "node:crypto";
import { renameSync } from "node:fs";
import { join } from "node:path";
import { homeCotalDir } from "./cotal-home.js";
import { readLocalRecordSource } from "./local-record-source.js";
import { CommandFailure } from "./output.js";
import { writeSecretFileAtomic } from "@cotal-ai/core";

/** What a Windows handoff records when its helper is interrupted before proving its job is empty. */
export const UPDATE_HANDOFF_INTERRUPTED = "The last automatic update was interrupted.";
export const WINDOWS_UPDATE_RESUME = "Automatic updates are paused for now and go on by themselves.";
export const WINDOWS_INTERRUPTED_UPDATE = `${UPDATE_HANDOFF_INTERRUPTED} ${WINDOWS_UPDATE_RESUME}`;
/** The same sentence as versions before this one recorded it. */
const interruptedBefore = `${UPDATE_HANDOFF_INTERRUPTED} Restart the computer or run \`cotal update\` to clear it.`;
/** Whether an attempt ended with such a pause, whichever version recorded it. */
export const isInterruptedUpdate = (result: string): boolean => [UPDATE_HANDOFF_INTERRUPTED, WINDOWS_INTERRUPTED_UPDATE, interruptedBefore].includes(result);
export interface WindowsUpdatePause { readonly nonce: string; readonly bootId: number; }

/** A record of an automatic update on Windows that doesn't hold what Cotal writes there. The background service moves it aside.
 *  A file that can't be read is another matter and keeps its own error. */
export class DamagedWindowsUpdateRecord extends Error {
  constructor(readonly path: string, what: string) { super(`invalid Windows automatic update ${what}`); this.name = "DamagedWindowsUpdateRecord"; }
}

/** One of these records, or undefined when there is none. The error for a damaged one says nothing of what stands in it. */
export function readWindowsUpdateRecord<T>(path: string, limit: number, what: string, valid: (value: any) => boolean): T | undefined {
  let source: Buffer | undefined;
  try { source = readLocalRecordSource(path, limit, true); }
  catch (error) { throw error instanceof CommandFailure && error.code === "SCHEMA_INVALID" ? new DamagedWindowsUpdateRecord(path, what) : error; }
  if (!source) return undefined;
  try {
    const value = JSON.parse(source.toString("utf8"));
    if (valid(value)) return value as T;
  } catch { /* Damaged as well. */ }
  throw new DamagedWindowsUpdateRecord(path, what);
}

/** Gives a damaged record another name beside its own, with its bytes as they are. */
export function setWindowsUpdateRecordAside(path: string): string {
  const kept = `${path}.corrupt.${randomBytes(8).toString("hex")}`;
  renameSync(path, kept);
  return kept;
}

/** A boot sequence comparison, never a wall-clock or process FILETIME subtraction. */
export function windowsBootDisposition(recorded: number, current: number): "same" | "later" {
  if (![recorded, current].every(value => Number.isInteger(value) && value >= 0 && value <= 0xffffffff) || current < recorded)
    throw new Error("Windows boot identity is unavailable or moved backwards");
  return current === recorded ? "same" : "later";
}

const updateNonce = (value: unknown): boolean => typeof value === "string" && /^[a-f0-9]{32}$/.test(value);

export function windowsUpdateManuallyCleared(nonce: string, home = homeCotalDir()): boolean {
  return readWindowsUpdateRecord<{ nonce: string }>(join(home, "update-windows-clear.json"), 4096, "clearance", value => value.v === 1 && updateNonce(value.nonce))?.nonce === nonce;
}

export function readWindowsUpdatePause(home = homeCotalDir()): WindowsUpdatePause | undefined {
  const pause = readWindowsUpdateRecord<WindowsUpdatePause | null>(join(home, "update-windows-paused.json"), 4096, "pause",
    value => value === null || value.v === 1 && updateNonce(value.nonce) && Number.isInteger(value.bootId) && value.bootId >= 0 && value.bootId <= 0xffffffff);
  return !pause || windowsUpdateManuallyCleared(pause.nonce, home) ? undefined : pause;
}

/** Successful manual reconciliation clears only the attempt it observed, never a future attempt. Its receipt names that attempt, or its
 *  pause when the receipt is gone. A record that can't be read never fails an update that is done: the background service looks after it. */
export function clearWindowsUpdateAfterManualSuccess(): void {
  const recorded = (file: string, limit: number): string | undefined => {
    try { return readWindowsUpdateRecord<{ nonce: string }>(join(homeCotalDir(), file), limit, "record", value => updateNonce(value.nonce))?.nonce; }
    catch { return undefined; }
  };
  const nonce = recorded("update-windows.json", 64 * 1024) ?? recorded("update-windows-paused.json", 4096);
  if (!nonce) return;
  try { windowsUpdateManuallyCleared(nonce); }
  catch (error) { if (error instanceof DamagedWindowsUpdateRecord) setWindowsUpdateRecordAside(error.path); }
  writeSecretFileAtomic(join(homeCotalDir(), "update-windows-clear.json"), `${JSON.stringify({ v: 1, nonce })}\n`);
}
