import { existsSync, realpathSync, statSync } from "node:fs";
import { dirname, join, sep } from "node:path";

/** What the person reads where that package is missing. */
export const NO_SESSION_PACKAGE = "a package that Cotal could not get from the npm registry when it was set up. Run `cotal ext seed --repair` there to try again";

/** A folder that can't be looked at, or goes away meanwhile, isn't there. */
function isFolder(path: string): boolean {
  try { return statSync(path).isDirectory(); } catch { return false; }
}

/** Whether the package that `reader` loads was installed with this connector. The list of saved chats, the history of a structured agent and a fork
 *  need it. npm leaves it out where it can't reach a registry, and otherwise puts it into the `node_modules` of the connector or into the one that the
 *  connector lies in. The readers are ES modules, so Node would go on to the folders above these. What lies there wasn't installed by Cotal, so a
 *  reader isn't started for it. */
export function hasSessionPackage(reader: string): boolean {
  let connector: string;
  try { connector = dirname(dirname(realpathSync(reader))); } catch { return false; }
  // npm puts the connector into a `node_modules` under its own name. Anywhere else, what lies around it isn't there for it.
  const byNpm = connector.endsWith(join(sep, "node_modules", "@cotal-ai", "connector-claude-code"));
  const places = [join(connector, "node_modules"), ...(byNpm ? [dirname(dirname(connector))] : [])];
  // Node takes the first folder of that name, whatever is in it.
  const found = places.map(place => join(place, "claude-agent-sdk-files")).find(isFolder);
  return found !== undefined && existsSync(join(found, "package.json"));
}

/** A fork begins with a copy of the conversation, which `reader` makes. The Manager asks before it sets up a seat for the fork. */
export function assertForkPackage(reader: string): void {
  if (!hasSessionPackage(reader)) throw new Error(`A fork of a Claude session needs ${NO_SESSION_PACKAGE}`);
}
