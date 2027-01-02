import { realpathSync } from "node:fs";
import { dirname, win32 } from "node:path";
import { executionIdentity } from "./execution-identity.js";

/** Where the Cotal app is installed, and the folder of the Node that this Manager runs on. */
export interface WindowsManagerFolders { installed: string; node: string }

/** Undefined unless this process is a Manager that runs from a private copy of Cotal and Node on Windows: one that the background service hosts, or
 *  one that `cotal up` started from the app. */
function hostedManagerFolders(): WindowsManagerFolders | undefined {
  const identity = process.platform === "win32" ? executionIdentity() : undefined;
  if (identity?.hostedManagerHome === undefined) return undefined;
  return { installed: dirname(dirname(dirname(identity.logicalEntry))), node: dirname(process.execPath) };
}

/** The search path of an agent on Windows: without the folder of the Cotal app, and with the Manager's own Node after everything else.
 *
 *  The service puts the app's folder on the path so that an agent app without a Node of its own can start. Windows can't replace a
 *  running program, so a command that an agent runs as plain `node` from there would stop the app's next update. The Manager's copy
 *  stays where it is when the app is updated, and the agent already depends on it for its own access. */
export function windowsAgentPath(path: string, manager = hostedManagerFolders(), realpath: (path: string) => string = realpathSync.native): string {
  if (!manager) return path;
  const key = (dir: string) => {
    let resolved = dir.trim().replace(/^"(.*)"$/, "$1");
    try { resolved = realpath(resolved); } catch { /* An absent folder still has a spelling. */ }
    return win32.normalize(resolved.replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\(?=[a-z]:)/i, "")).replace(/\\+$/, "").toLowerCase();
  };
  const installed = key(manager.installed), node = key(manager.node);
  const entries = path.split(win32.delimiter);
  if (!entries.some(dir => dir && key(dir) === installed)) return path;
  return [...entries.filter(dir => !dir || ![installed, node].includes(key(dir))), manager.node].join(win32.delimiter);
}
