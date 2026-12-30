/**
 * The rules that keep a Claude Code agent's file tools out of the records Cotal keeps beside a project. In the
 * modes that approve edits by themselves, Claude Code guards `.git` and `.claude` but not `.cotal`. A rule covers
 * its file tools and the file commands it recognizes in a shell command, and it holds in every permission mode.
 * It is no wall: a program that the agent may run can still write there.
 */
import { join } from "node:path";
import { rulePaths } from "./skill-plugins.js";

/** What Cotal alone writes in a workspace's `.cotal`: how its agents were started and which conversation each
 *  holds, then its broker, its credentials and one folder per space. A person may ask an agent to write
 *  `agents`, `attachments` and the settings files, and `seat-homes` holds the home of a carried agent itself. */
const FOLDERS = ["run", "claude-sessions", "seat-records", "seat-stores", "stopped-agents", "continuity", "nats", "auth", "account-jwts", "space.*"];

/** The launch arguments that deny edits in those folders, none for a launch that names no workspace. */
export function ownRecordArgs(workspaceRoot: string | undefined, platform: NodeJS.Platform = process.platform): string[] {
  if (workspaceRoot === undefined) return [];
  const [root] = rulePaths([join(workspaceRoot, ".cotal")], platform);
  // Claude Code ends a rule at the parenthesis that closes it, so a path may hold pairs only.
  if (root === undefined || /[()]/.test(root.replace(/\([^()]*\)/g, ""))) return [];
  return ["--disallowedTools", FOLDERS.map((folder) => `Edit(${root}/${folder}/**)`).join(",")];
}
