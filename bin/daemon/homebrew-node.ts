/** Homebrew's fixed path to a Node.js. Only Node's built-ins, because the service reads it before it loads anything else. */
import { existsSync, lstatSync, realpathSync } from "node:fs";

const PLACE = /^(\/.+)\/(?:Cellar\/(node(?:@\d+)?)\/[^/]+|opt\/(node(?:@\d+)?))\/bin\/node$/;

/**
 * `<prefix>/opt/<formula>/bin/node` for a Node.js that Homebrew installed on this Mac. An upgrade deletes the folder of the version and
 * moves this link to the next one, and Homebrew's Node.js doesn't start from a copy. Nothing for any other Node.js, when the link doesn't
 * lead to the same formula of the same Homebrew, and when another account owns a part of the way or can write the file.
 */
export function homebrewNode(node: string): string | undefined {
  const [, prefix, kept, linked] = (process.platform === "darwin" && PLACE.exec(node)) || [], formula = kept ?? linked;
  if (!prefix || !formula) return undefined;
  const keg = `${prefix}/opt/${formula}`, link = `${keg}/bin/node`, cellar = `${prefix}/Cellar/${formula}`;
  try {
    const file = realpathSync.native(link), version = file.slice(cellar.length + 1, -"/bin/node".length);
    if (!version || version.includes("/") || file !== `${cellar}/${version}/bin/node`) return undefined;
    // Homebrew's folders can be written by the administrators' group, so only their owner is checked, as for Cotal's own package folder.
    for (const path of [prefix, `${prefix}/opt`, keg, `${prefix}/Cellar`, cellar, `${cellar}/${version}`, `${cellar}/${version}/bin`]) if (!ours(lstatSync(path).uid)) return undefined;
    const info = lstatSync(file);
    return info.isFile() && ours(info.uid) && (info.mode & 0o022) === 0 ? link : undefined;
  } catch { return undefined; }
}

const ours = (uid: number): boolean => uid === 0 || uid === process.getuid?.();

/** What the service's start line names for `node`: Homebrew's fixed path to it, or `node` itself. A file that is gone keeps its own path, because
 *  that is how a service that needs a repair is told from one that runs. */
export const startLineNode = (node: string): string => existsSync(node) ? homebrewNode(node) ?? node : node;

/**
 * For the service and its Managers, when launchd started them through the fixed path. Node.js names the folder of its version in
 * `process.execPath` all the same. That folder goes with the next upgrade while the process runs on, and everything it starts later would
 * fail. So it starts them through the fixed path too.
 */
export function keepHomebrewNode(words = process.argv.slice(2), byLaunchd = process.ppid === 1): void {
  const link = process.argv0, own = words[0] === "__machine-manager" || (words[0] === "daemon" && words[1] === "serve");
  if (own && byLaunchd && homebrewNode(link) === link && realpathSync.native(link) === process.execPath) process.execPath = link;
}
