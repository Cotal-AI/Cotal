/**
 * The permission mode that a start request named for a Claude Code agent. The agent's record names such an option and never
 * holds its value. So the start leaves a private file of the lifecycle, beside its inline snapshot, that has the mode in its
 * NAME, and the record lists that file with the others the agent needs to start again. A wake takes the mode from the record.
 * The agent can write in that folder, so what is in the file or lies beside it decides nothing.
 * It is the mode of the launch. The connector lowers it to the one the agent was last in.
 */
import { writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { ensureDirNoSymlink } from "@cotal-ai/core";
import { CLAUDE_PERMISSION_MODES, claudePermissionModePath, inlinePersonaDir, inlineSnapshotPath, type ClaudePermissionMode } from "./launch.js";
import type { ManagerResumeAgent } from "./manager.js";

const PERMISSION_MODE = "permission-mode";

/** Whether the request named the permission mode and nothing else that the record can't hold. */
const onlyPermissionMode = (connector: string, unresolved: readonly string[] | undefined): boolean =>
  connector === "claude" && unresolved?.length === 1 && unresolved[0] === PERMISSION_MODE;

export const usesClaudePermissionMode = ({ launch }: ManagerResumeAgent): boolean => onlyPermissionMode(launch.connector, launch.unresolvedLaunchOptionKeys);

/** Whether a launch has a private file of its lifecycle that goes when the agent does. */
export const keepsLaunchFile = (connector: string, launch: Pick<ManagerResumeAgent["launch"], "source" | "unresolvedLaunchOptionKeys">): boolean =>
  launch.source.kind === "inline" || onlyPermissionMode(connector, launch.unresolvedLaunchOptionKeys);

/** Leave the file of the mode a start request named, where that is all it named. Returns the mode it is for. */
export function saveClaudePermissionMode(root: string, lifecycleUid: string, connector: string, unresolved: readonly string[], options: Record<string, unknown> | undefined): ClaudePermissionMode | undefined {
  const mode = CLAUDE_PERMISSION_MODES.find((known) => known === options?.[PERMISSION_MODE]);
  if (!onlyPermissionMode(connector, unresolved) || !mode) return undefined;
  const dir = ensureDirNoSymlink(root, ".cotal", "run", "inline"), path = resolve(claudePermissionModePath(root, lifecycleUid, mode));
  if (dirname(path) !== resolve(dir)) throw new Error(`unsafe lifecycle uid "${lifecycleUid}" - its permission mode's path escapes ${dir}`);
  writeFileSync(path, "The name of this file is the permission mode that its agent was started in. Cotal reads nothing in it.\n", { mode: 0o600, flag: "wx" });
  return mode;
}

/** The mode that an agent's record names. Undefined unless the record lists one file of that folder beside the agent's own
 *  snapshot, and that one is this lifecycle's file for a mode Cotal keeps. */
export function recordedClaudePermissionMode(root: string, { identity: { lifecycleUid }, dependencies }: Pick<ManagerResumeAgent, "identity" | "dependencies">): ClaudePermissionMode | undefined {
  const [file, ...more] = dependencies.map((path) => resolve(path))
    .filter((path) => dirname(path) === resolve(inlinePersonaDir(root)) && path !== resolve(inlineSnapshotPath(root, lifecycleUid)));
  return more.length ? undefined : CLAUDE_PERMISSION_MODES.find((mode) => file === resolve(claudePermissionModePath(root, lifecycleUid, mode)));
}

/** The recorded mode as the launch option it was. Throws for an agent from before Cotal recorded it and for one started in a
 *  mode that Cotal doesn't keep. That the file is still there is checked with the record's other files. */
export function readClaudePermissionMode(root: string, entry: ManagerResumeAgent): Record<string, unknown> {
  const mode = recordedClaudePermissionMode(root, entry);
  if (!mode) throw new Error(`imperative launch options have no non-secret durable source (${PERMISSION_MODE})`);
  return { [PERMISSION_MODE]: mode };
}
