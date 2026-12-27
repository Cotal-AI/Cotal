import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";

/** What the person reads where that package is missing. */
export const NO_SESSION_PACKAGE = "a package that Cotal could not get from the npm registry when it was set up. Run `cotal ext seed --repair` there to try again";

/** Whether the package that `reader` loads was installed with this connector. The list of saved chats, the history of a structured agent and a fork
 *  need it. npm leaves it out where it can't reach a registry, and otherwise puts it into the `node_modules` of the connector or into the one that the
 *  connector lies in. The readers are ES modules, so Node would go on to the folders above these. What lies there wasn't installed by Cotal, so a
 *  reader isn't started for it. */
export function hasSessionPackage(reader: string): boolean {
  let connector: string;
  try { connector = dirname(dirname(realpathSync(reader))); } catch { return false; }
  const around = dirname(dirname(connector)), places = [join(connector, "node_modules"), ...(basename(around) === "node_modules" ? [around] : [])];
  return places.some(place => existsSync(join(place, "claude-agent-sdk-files", "package.json")));
}

/** A fork begins with a copy of the conversation, which `reader` makes. The Manager asks before it sets up a seat for the fork. */
export function assertForkPackage(reader: string): void {
  if (!hasSessionPackage(reader)) throw new Error(`A fork of a Claude session needs ${NO_SESSION_PACKAGE}`);
}
