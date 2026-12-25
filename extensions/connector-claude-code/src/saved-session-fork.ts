import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { LOCAL_FORK_SNAPSHOT_MAX_BYTES, type LaunchOpts } from "@cotal-ai/core";
import { isClaudePickerForkRef } from "./retained-picker-fork.js";
import { claudeLocalStore, exactClaudeTranscript, isClaudeSessionId, readClaudeForkSnapshot } from "./saved-session-record.js";
import { claudeSeatMode } from "./structured-launch.js";

/** A live seat's store, as the Manager names it for a fork of that seat. */
const LIVE_STORE = /^live:[\x21-\x7e]{1,200}$/;

/** A live seat's transcript, as the Manager captured it from that seat at the approved revision. */
function approvedLiveSnapshot(snapshot: Uint8Array, revision: string, cwd: string, sessionId: string): string | undefined {
  const bytes = Buffer.from(snapshot);
  if (!bytes.length || bytes.length > LOCAL_FORK_SNAPSHOT_MAX_BYTES || bytes[bytes.length - 1] !== 10 ||
    createHash("sha256").update(bytes).digest("hex") !== revision) return undefined;
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); } catch { return undefined; }
  return exactClaudeTranscript(text, cwd, sessionId) ? text : undefined;
}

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

/** Validate the same store and directory from the actual child environment. Read the selected
 * revision only at final launch; preflight never copies the transcript or creates an artifact. */
export function captureClaudeSavedSessionFork(opts: LaunchOpts, env: NodeJS.ProcessEnv): string | undefined {
  if (opts.resumeFromHandle !== true) return undefined;
  const { cwd, resume, resumeSource } = opts;
  if (!cwd || !isClaudeSessionId(resume) || !resumeSource || resumeSource.cwd !== cwd || (resumeSource.snapshot !== undefined && !LIVE_STORE.test(resumeSource.store)))
    throw new Error("A Claude saved-session handle has no approved local source; list the saved sessions again.");
  if (opts.validateOnly) return undefined;
  if (resumeSource.snapshot !== undefined) {
    const text = realpathSync(cwd) === cwd ? approvedLiveSnapshot(resumeSource.snapshot, resumeSource.revision, cwd, resume) : undefined;
    if (text === undefined) throw new Error("The approved live Claude session does not match this launch; open the source session again.");
    return text;
  }
  try {
    const store = claudeLocalStore(cwd, env);
    if (store?.identity === resumeSource.store && realpathSync(cwd) === cwd) {
      const text = readClaudeForkSnapshot(store, cwd, resume, resumeSource.revision);
      if (text !== undefined && claudeLocalStore(cwd, env)?.identity === resumeSource.store) return text;
    }
  } catch {
    // Never return private profile paths or transcript parse diagnostics.
  }
  throw new Error("The approved Claude saved session changed or could not be copied; list the saved sessions again.");
}
