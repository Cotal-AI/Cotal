import { realpathSync } from "node:fs";
import type { LaunchOpts } from "@cotal-ai/core";
import { isClaudePickerForkRef } from "./retained-picker-fork.js";
import { claudeLocalStore, isClaudeSessionId, readClaudeForkSnapshot } from "./saved-session-record.js";

/** Saved-session handles locate a particular record in the interactive launch store. A native flag
 * can change the record, cwd, persistence or seat mode. Handle launches use the normal typed
 * launch fields instead of raw native overrides. Legacy native-id launches keep their options. */
export function assertClaudeSavedSessionFork(opts: LaunchOpts): void {
  const retained = isClaudePickerForkRef(opts.resume);
  if (opts.resumeFromHandle !== true && !retained) return;
  if ((opts.resumeFromHandle ? !isClaudeSessionId(opts.resume) : opts.resumeSource !== undefined) || opts.carried || opts.continueSession || opts.reopenSession)
    throw new Error("A Claude saved-session handle can only fork its local source session.");
  const mode = opts.launchOptions?.["seat-mode"];
  if (mode !== undefined && mode !== "interactive")
    throw new Error("A Claude saved-session handle requires an interactive seat.");
  if (Object.keys(opts.launchOptions ?? {}).some((key) => key !== "seat-mode"))
    throw new Error("A Claude saved-session handle cannot be combined with raw native launch options.");
}

/** Validate the same store and directory from the actual child environment. Read the selected
 * revision only at final launch; preflight never copies the transcript or creates an artifact. */
export function captureClaudeSavedSessionFork(opts: LaunchOpts, env: NodeJS.ProcessEnv): string | undefined {
  if (opts.resumeFromHandle !== true) return undefined;
  const { cwd, resume, resumeSource } = opts;
  if (!cwd || !isClaudeSessionId(resume) || !resumeSource || resumeSource.cwd !== cwd)
    throw new Error("A Claude saved-session handle has no approved local source; list the saved sessions again.");
  if (opts.validateOnly) return undefined;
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
