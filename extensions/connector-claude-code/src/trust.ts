import type { StartupBlocker, StartupReply } from "@cotal-ai/core";
import { CLAUDE_BYPASS_BLOCKER_ID } from "./startup-acceptance.js";

/** An authorized managed launch accepts its workspace through Claude's own dialog, which Claude
 * draws in one of two layouts. A numbered list with Yes first and selected is confirmed with Enter.
 * A list with No first and selected gets Down, then Enter only once Yes shows selected, rather than
 * a blind answer to the default No choice. Claude persists its own trust state; Cotal never edits
 * the operator's config file. */
export const CLAUDE_WORKSPACE_TRUST_REPLIES: readonly StartupReply[] = Object.freeze([
  Object.freeze({ prompt: "❯ 1. Yes, I trust this folder\n2. No, exit", key: "Enter" as const, optional: true }),
  Object.freeze({ prompt: "❯ No, exit\nYes, I trust this folder", key: "Down" as const }),
  Object.freeze({ prompt: "No, exit\n❯ Yes, I trust this folder", key: "Enter" as const }),
]);

/** Claude's input screen. Claude skips the development-channels warning when channels are off for
 * the session, for example under a Team or Enterprise org that has not set `channelsEnabled`, or on
 * a third-party provider. Its footer then shows `(shift+tab to cycle)` in every permission mode but
 * the default one, which shows `? for shortcuts`, or `manual mode on` from Claude Code 2.1.330. No
 * startup dialog draws any of these texts. */
export const CLAUDE_READY_TEXTS: readonly string[] = Object.freeze(["(shift+tab to cycle)", "? for shortcuts", "manual mode on"]);

/** Screens Claude shows before its input screen that only its user may answer: the first-run text
 * style picker, the login method choice, and the Bypass Permissions warning that a managed seat's
 * default mode raises until its user accepts it once. The startup watch never answers them. */
export const CLAUDE_STARTUP_BLOCKERS: readonly StartupBlocker[] = Object.freeze([
  Object.freeze({
    id: "claude-first-run-setup",
    prompt: "Choose the text style that looks best with your terminal",
    reason: "Claude Code is waiting for you to finish its first-run setup.",
  }),
  Object.freeze({
    id: "claude-login-method",
    prompt: "Select login method:",
    reason: "Claude Code is waiting for you to choose a sign-in method.",
  }),
  Object.freeze({
    id: CLAUDE_BYPASS_BLOCKER_ID,
    prompt: "WARNING: Claude Code running in Bypass Permissions mode",
    reason: "Claude Code is waiting for you to accept Bypass Permissions mode.",
  }),
]);
