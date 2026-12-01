import type { LaunchOpts } from "@cotal-ai/core";

type Passthrough = readonly (readonly [string, string])[];

/** Exact tool names for managed launches. Other tools keep Claude's native permission behavior. */
export const CLAUDE_MESH_AUTO_ALLOWED_TOOLS = [
  "cotal_channel_info",
  "cotal_channel_mode",
  "cotal_channels",
  "cotal_connection_status",
  "cotal_dm",
  "cotal_docs",
  "cotal_inbox",
  "cotal_join",
  "cotal_leave",
  "cotal_orientation",
  "cotal_reconnect",
  "cotal_roster",
  "cotal_send",
  "cotal_status",
  "cotal_yield",
] as const;

export const isAllowedTools = (key: string): boolean => key === "allowedTools" || key === "allowed-tools";

export function allowsMeshTools(opts: LaunchOpts, passthrough: Passthrough): boolean {
  if (!opts.cwd || passthrough.some(([key, value]) => key === "dangerously-skip-permissions" || (isAllowedTools(key) && value === ""))) return false;
  const mode = passthrough.find(([key]) => key === "permission-mode")?.[1];
  return opts.askPermissions === true || mode === "default" || mode === "acceptEdits";
}
