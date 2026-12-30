/**
 * The permission mode that a start request named for a Claude Code agent. The agent's record names such an option and never
 * holds its value, so the mode is kept in a private file of the lifecycle, beside its inline snapshot. A wake reads it back.
 * It is the mode of the launch. The connector lowers it to the one the agent was last in.
 */
import { existsSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { ensureDirNoSymlink, realDirNoSymlink } from "@cotal-ai/core";
import { claudePermissionModePath } from "./launch.js";
import type { ManagerResumeAgent } from "./manager.js";
import { readOwnedPrivateFile } from "./resume.js";

const PERMISSION_MODE = "permission-mode";
const MODES: readonly unknown[] = ["default", "acceptEdits", "auto", "bypassPermissions"];

/** Whether the request named the permission mode and nothing else that the record can't hold. */
const onlyPermissionMode = (connector: string, unresolved: readonly string[] | undefined): boolean =>
  connector === "claude" && unresolved?.length === 1 && unresolved[0] === PERMISSION_MODE;

export const usesClaudePermissionMode = ({ launch }: ManagerResumeAgent): boolean => onlyPermissionMode(launch.connector, launch.unresolvedLaunchOptionKeys);

/** Whether a launch has a private file of its lifecycle that goes when the agent does. */
export const keepsLaunchFile = (connector: string, launch: Pick<ManagerResumeAgent["launch"], "source" | "unresolvedLaunchOptionKeys">): boolean =>
  launch.source.kind === "inline" || onlyPermissionMode(connector, launch.unresolvedLaunchOptionKeys);

/** Save the mode a start request named, where that is all it named. Returns whether there is a file now. */
export function saveClaudePermissionMode(root: string, lifecycleUid: string, connector: string, unresolved: readonly string[], options: Record<string, unknown> | undefined): boolean {
  const permissionMode = options?.[PERMISSION_MODE];
  if (!onlyPermissionMode(connector, unresolved) || !MODES.includes(permissionMode)) return false;
  const dir = ensureDirNoSymlink(root, ".cotal", "run", "inline"), path = resolve(claudePermissionModePath(root, lifecycleUid));
  if (dirname(path) !== resolve(dir)) throw new Error(`unsafe lifecycle uid "${lifecycleUid}" - its permission mode's path escapes ${dir}`);
  writeFileSync(path, `${JSON.stringify({ version: 1, lifecycleUid, permissionMode })}\n`, { mode: 0o600, flag: "wx" });
  return true;
}

/** The saved mode as the launch option it was. Throws the reason where the agent can't be started again with it. */
export function readClaudePermissionMode(root: string, entry: ManagerResumeAgent): Record<string, unknown> {
  const { lifecycleUid } = entry.identity, path = claudePermissionModePath(root, lifecycleUid);
  // An agent from before Cotal saved the mode, or one started in a mode that Cotal doesn't keep.
  if (!existsSync(path)) throw new Error(`imperative launch options have no non-secret durable source (${PERMISSION_MODE})`);
  let saved: Record<string, unknown> | null = null;
  try {
    if (realDirNoSymlink(root, ".cotal", "run", "inline")) saved = JSON.parse(readOwnedPrivateFile(path) ?? "null") as Record<string, unknown> | null;
  } catch { /* refused below */ }
  if (saved?.version !== 1 || saved.lifecycleUid !== lifecycleUid || !MODES.includes(saved.permissionMode)) throw new Error(`the ${PERMISSION_MODE} this agent was started with could not be read`);
  return { [PERMISSION_MODE]: saved.permissionMode };
}
