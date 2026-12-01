import type { LaunchOpts } from "@cotal-ai/core";
import { isClaudeSessionId } from "./saved-session-record.js";

/** Saved-session handles locate a particular record in the interactive launch store. A native flag
 * can change the record, cwd, persistence or seat mode. Handle launches use the normal typed
 * launch fields instead of raw native overrides. Legacy native-id launches keep their options. */
export function assertClaudeSavedSessionFork(opts: LaunchOpts): void {
  if (opts.resumeFromHandle !== true) return;
  if (!isClaudeSessionId(opts.resume) || opts.carried || opts.continueSession || opts.reopenSession)
    throw new Error("A Claude saved-session handle can only fork its local source session.");
  const mode = opts.launchOptions?.["seat-mode"];
  if (mode !== undefined && mode !== "interactive")
    throw new Error("A Claude saved-session handle requires an interactive seat.");
  if (Object.keys(opts.launchOptions ?? {}).some((key) => key !== "seat-mode"))
    throw new Error("A Claude saved-session handle cannot be combined with raw native launch options.");
}
