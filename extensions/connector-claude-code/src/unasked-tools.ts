/** What Claude Code writes before the name of a tool of Cotal's own server. A project's own server called `cotal` doesn't get these names in a launch
 *  by Cotal: Claude Code takes the server of the launch and doesn't start the project's. */
export const COTAL_TOOL = "mcp__cotal__";

/** The Cotal tools that a managed agent uses without a question, also in a mode that asks. These read, answer, or change only what the agent itself
 *  listens to. Any other tool asks, one added later too. A person's own rule that asks for one of these or denies it wins. */
export const UNASKED_TOOLS: ReadonlySet<string> = new Set([
  "cotal_inbox", "cotal_history", "cotal_roster", "cotal_overview", "cotal_orientation", "cotal_docs", "cotal_channels", "cotal_channel_info", "cotal_personas",
  "cotal_endpoints", "cotal_describe", "cotal_connection_status",
  "cotal_send", "cotal_dm", "cotal_anycast", "cotal_status", "cotal_yield",
  "cotal_join", "cotal_leave", "cotal_channel_mode",
]);
