import type { StartupBlocker, StartupReply } from "@cotal-ai/core";

/** An authorized managed launch accepts its workspace through Claude's own dialog, which Claude
 * draws in one of three layouts. A numbered list with Yes first and selected is confirmed with Enter.
 * The other two put No first and selected: `No, exit`, and `No, continue without its permissions`
 * for a folder whose settings an earlier Yes on a parent folder does not cover. Each gets Down, then
 * Enter only once Yes shows selected, rather than a blind answer to the default No choice. The
 * inherited pair comes first and is optional as a whole, so its Enter also answers that layout when
 * Yes is already selected. Every layout names the Yes row in full, because the same No rows also
 * stand above a Yes that trusts more than the workspace (see {@link CLAUDE_STARTUP_BLOCKERS}).
 * Claude persists its own trust state; Cotal never edits the operator's config file. */
export const CLAUDE_WORKSPACE_TRUST_REPLIES: readonly StartupReply[] = Object.freeze([
  Object.freeze({ prompt: "❯ 1. Yes, I trust this folder\n2. No, exit", key: "Enter" as const, optional: true }),
  Object.freeze({ prompt: "❯ No, continue without its permissions\nYes, I trust this folder", key: "Down" as const, optional: true }),
  Object.freeze({ prompt: "No, continue without its permissions\n❯ Yes, I trust this folder", key: "Enter" as const, optional: true }),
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
 * style picker, the login method choice, the Bypass Permissions warning, the Auto preference dialog,
 * the questions about a folder's MCP servers and an extra folder, the one about compaction, and the
 * trust dialogs whose Yes covers more than the folder a launch names. The repository ones are known by
 * their Yes row above the dialog's footer, because their short titles can also stand in ordinary
 * output. Cotal never answers them; a seat that stops on one fails at the startup bound with the step
 * that clears it. */
export const CLAUDE_STARTUP_BLOCKERS: readonly StartupBlocker[] = Object.freeze([
  Object.freeze({
    prompt: "Choose the text style that looks best with your terminal",
    reason: "Claude Code is showing its first-run setup, which Cotal does not answer. Run `claude` once in a terminal as this user, finish setup and log in, then launch again.",
  }),
  Object.freeze({
    prompt: "Select login method:",
    reason: "Claude Code is not logged in for this user and asks for a login method, which Cotal does not answer. Run `claude` once in a terminal and log in, or pass a credential the connector forwards, such as CLAUDE_CODE_OAUTH_TOKEN, then launch again.",
  }),
  Object.freeze({
    prompt: "WARNING: Claude Code running in Bypass Permissions mode",
    reason: "Claude Code asks this user to accept Bypass Permissions mode. Cotal never accepts it for you. Choose Auto or Ask, or confirm Full access yourself in Claude Code.",
  }),
  Object.freeze({
    prompt: "Make auto mode your default permission mode",
    reason: "Claude Code is asking whether to make Auto your personal default. Open Claude Code on this computer and answer that question yourself, then launch again.",
  }),
  // The last two rows of each question, as Claude Code 2.1.358 draws them. A title alone can also stand in a conversation that is opened again.
  Object.freeze({
    prompt: "❯ Continue without using this MCP server\nenter to confirm · esc to reject",
    reason: "Claude Code asks whether to use an MCP server that the agent's folder declares in its `.mcp.json`. Cotal never answers that for you, because using it starts a program the folder brings. Run `claude` once in that folder and choose there, then launch again.",
  }),
  Object.freeze({
    prompt: "Enable selected\nspace to select · esc to reject all",
    reason: "Claude Code asks which MCP servers to use of those that the agent's folder declares in its `.mcp.json`. Cotal never answers that for you, because using one starts a program the folder brings. Run `claude` once in that folder and choose there, then launch again.",
  }),
  Object.freeze({
    prompt: "Yes, add it\nenter to confirm · esc to exit",
    reason: "Claude Code asks whether this agent may also work in the extra folder it was launched with (`--add-dir`). Cotal never answers that for you. Run `claude` once in that folder and trust it there, then launch again, or launch without the extra folder.",
  }),
  // The one row of this question that names neither a size nor a model. Enter on it changes the user's own setting.
  // Claude Code asks once: it counts the question as asked when it has shown it.
  Object.freeze({
    prompt: "❯ Apply (all models)",
    reason: "Claude Code asked its one-time question about how early to compact long sessions. Cotal did not answer it, so your own setting is unchanged. Launch again. If the question comes back, run `claude` once in a terminal as this user and choose.",
  }),
  Object.freeze({
    prompt: "Yes, I trust this repository\nenter to confirm · esc to cancel",
    reason: "Claude Code asks this user to trust the whole repository, not only the folder this agent starts in. Cotal never answers that for you. Run `claude` once in that folder, choose \"Yes, I trust this repository\" if you do, then launch again.",
  }),
  Object.freeze({
    prompt: "Yes, I trust this repository and my home folder\nenter to confirm · esc to cancel",
    reason: "Claude Code asks this user to trust a repository that is also their home folder. Cotal never answers that for you. Start the agent in a folder outside that repository, or run `claude` once in the folder and answer the question yourself, then launch again.",
  }),
  Object.freeze({
    prompt: "Trust every worktree listed in this folder, now or later?",
    reason: "Claude Code asks this user to trust every worktree listed in the folder, now or later. Cotal never answers that for you. Run `claude` once in that folder and answer the question yourself, then launch again.",
  }),
]);
