import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { LOCAL_FORK_FILE_MAX_BYTES, LOCAL_FORK_SNAPSHOT_MAX_BYTES, RECEIVED_SESSION_STORE, type LaunchOpts, type LocalForkSnapshotFile, type SavedSessionSource } from "@cotal-ai/core";
import { isClaudePickerForkRef } from "./retained-picker-fork.js";
import { exactClaudeTranscript, isClaudeSessionId } from "./saved-session-record.js";
import { claudeSeatMode } from "./structured-launch.js";

/** A live seat's store, as the Manager names it for a fork of that seat. */
const LIVE_STORE = /^live:[\x21-\x7e]{1,200}$/;

/** Whether a source is a session file that another computer sent, checked and held open by the Manager. */
export const isReceivedClaudeSession = (source: SavedSessionSource): boolean =>
  source.store.startsWith(RECEIVED_SESSION_STORE) && source.snapshotFile !== undefined && source.recordedCwd !== undefined;

/** A live seat's transcript, as the Manager captured it from that seat at the approved revision. */
function approvedLiveSnapshot(snapshot: Uint8Array, revision: string, cwd: string, sessionId: string): string | undefined {
  const bytes = Buffer.from(snapshot);
  if (!bytes.length || bytes.length > LOCAL_FORK_SNAPSHOT_MAX_BYTES || bytes[bytes.length - 1] !== 10 ||
    createHash("sha256").update(bytes).digest("hex") !== revision) return undefined;
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); } catch { return undefined; }
  return exactClaudeTranscript(text, cwd, sessionId) ? text : undefined;
}

/** Use the Manager-pinned descriptor throughout the native fork. */
function approvedFile(file: LocalForkSnapshotFile, revision: string, cwd: string, recordedCwd: string | undefined): ApprovedFile {
  const received = recordedCwd !== undefined;
  if (!Number.isSafeInteger(file.size) || file.size < 1 || (!received && file.size > LOCAL_FORK_FILE_MAX_BYTES) || realpathSync(cwd) !== cwd)
    throw new Error(received ? "The received Claude session does not match this launch; move the session again."
      : "The approved live Claude session does not match this launch; open the source session again.");
  return { fd: file.fd, size: file.size, revision, ...(received && { recordedCwd }) };
}

/** An open file that a launch forks. The messages of a received one name `recordedCwd`, a folder of the other computer. */
export interface ApprovedFile { fd: number; size: number; revision: string; recordedCwd?: string }

/** Saved-session handles locate a particular record in the interactive launch store. A native flag
 * can change the record, cwd, persistence or seat mode. Handle launches use the normal typed
 * launch fields instead of raw native overrides. Legacy native-id launches keep their options. */
export function assertClaudeSavedSessionFork(opts: LaunchOpts): void {
  const retained = isClaudePickerForkRef(opts.resume);
  if (opts.resumeFromHandle !== true && !retained) return;
  if ((opts.resumeFromHandle ? !isClaudeSessionId(opts.resume) : opts.resumeSource !== undefined) || opts.carried || opts.continueSession || opts.reopenSession)
    throw new Error("A Claude saved-session handle can only fork its local source session.");
  // The mode the seat gets, also where its launch names none.
  if (claudeSeatMode(opts) !== "interactive")
    throw new Error("A Claude saved-session handle requires an interactive seat.");
  if (Object.keys(opts.launchOptions ?? {}).some((key) => key !== "seat-mode"))
    throw new Error("A Claude saved-session handle cannot be combined with raw native launch options.");
}

/** Local saved bytes are read at publication; only a live handoff or a received session carries bytes here. */
export function captureClaudeSavedSessionFork(opts: LaunchOpts): string | ApprovedFile | undefined {
  if (opts.resumeFromHandle !== true) return undefined;
  const { cwd, resume, resumeSource } = opts;
  if (!cwd || !isClaudeSessionId(resume) || !resumeSource || resumeSource.cwd !== cwd ||
      (resumeSource.recordedCwd !== undefined && !isReceivedClaudeSession(resumeSource)) ||
      (resumeSource.snapshot !== undefined && resumeSource.snapshotFile !== undefined) ||
      ((resumeSource.snapshot !== undefined || resumeSource.snapshotFile !== undefined) && !LIVE_STORE.test(resumeSource.store) && !isReceivedClaudeSession(resumeSource)))
    throw new Error("A Claude saved-session handle has no approved local source; list the saved sessions again.");
  if (opts.validateOnly) return undefined;
  if (resumeSource.snapshotFile !== undefined)
    return approvedFile(resumeSource.snapshotFile, resumeSource.revision, cwd, resumeSource.recordedCwd);
  if (resumeSource.snapshot !== undefined) {
    let text: string | undefined;
    try { if (realpathSync(cwd) === cwd) text = approvedLiveSnapshot(resumeSource.snapshot, resumeSource.revision, cwd, resume); }
    catch { /* use the same refusal for an unavailable working directory */ }
    if (text === undefined) throw new Error("The approved live Claude session does not match this launch; open the source session again.");
    return text;
  }
  return undefined;
}
