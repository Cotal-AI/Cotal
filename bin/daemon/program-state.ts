import { accessSync, constants, lstatSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { CommandFailure } from "@cotal-ai/workspace/local-observation";

/** Whether the program a recorded service starts is there, is gone, or can't be told. Only a path that is not there is gone. */
export type ProgramState = "there" | "gone" | "unread";

export function programState(path: string, strict = false): ProgramState {
  if (!isAbsolute(path)) return "unread";
  try { return statSync(path).isFile() ? "there" : "unread"; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "gone";
    if (strict) throw new CommandFailure("refused", "TARGET_UNAVAILABLE", (error as Error).message, { cause: error });
    return "unread";
  }
}

/** One answer for every file the service needs: whatever can't be told decides, then whatever is gone. */
export function programsState(files: readonly string[]): ProgramState {
  const states = files.map(path => programState(path));
  return states.includes("unread") ? "unread" : states.includes("gone") ? "gone" : "there";
}

/** Whether the package that holds `path` was removed, which is more than not finding the path: a missing volume, a folder that is not mounted yet
 *  and a version manager's folder at sign-in give the same answer. It is removed only when nothing at all stands at the package folder, two
 *  levels above the program (`…/node_modules/cotal-ai`, not even a link that leads nowhere, as `npm link` and pnpm leave it), and the folder
 *  that held it, `node_modules`, is still there and can be read and searched. A package folder that is there without its program is
 *  broken, not removed. npm first moves a package aside, to `.cotal-ai-…` in the same folder, and deletes it there once the new one is
 *  complete. So a package that stands aside with its package.json or its program may be on its way back, which isn't removed either. On Windows
 *  npm can't delete a file that a running process has open, as the service has the package's native files. What is left aside then has
 *  neither of the two, and the package is removed. Anything else can't be told. */
export function packageRemoved(path: string): ProgramState {
  const state = programState(path);
  if (state !== "gone") return state;
  const packageDir = dirname(dirname(path)), holder = dirname(packageDir);
  if (basename(holder) !== "node_modules") return "unread";
  try {
    if (lstatSync(packageDir, { throwIfNoEntry: false }) !== undefined) return "unread";
    if (!statSync(holder).isDirectory()) return "unread";
    accessSync(holder, constants.R_OK | constants.X_OK);
    const parts = ["package.json", relative(packageDir, path)];
    if (readdirSync(holder).some(name => name.startsWith(`.${basename(packageDir)}-`)
      && parts.some(part => lstatSync(join(holder, name, part), { throwIfNoEntry: false }) !== undefined))) return "unread";
    return "gone";
  } catch { return "unread"; }
}
