import { existsSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";

/** What the person reads where that package is missing. */
export const NO_SESSION_PACKAGE = "a package that Cotal could not get from the npm registry when it was set up. Run `cotal ext seed --repair` there to try again";

/** Whether `reader` finds the package that it loads. The list of saved chats, the history of a structured agent and a fork need it. npm leaves
 *  it out where it can't reach a registry. The readers are ES modules, so Node looks for it only in the `node_modules` of the folders above them. */
export function hasSessionPackage(reader: string): boolean {
  let dir: string;
  try { dir = dirname(realpathSync(reader)); } catch { return false; }
  for (;; dir = dirname(dir)) {
    if (existsSync(join(dir, "node_modules", "claude-agent-sdk-files", "package.json"))) return true;
    if (dir === dirname(dir)) return false;
  }
}

/** A fork begins with a copy of the conversation, which `reader` makes. The Manager asks before it sets up a seat for the fork. */
export function assertForkPackage(reader: string): void {
  if (!hasSessionPackage(reader)) throw new Error(`A fork of a Claude session needs ${NO_SESSION_PACKAGE}`);
}
