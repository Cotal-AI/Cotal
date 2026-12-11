import { mkdirSync, realpathSync, rmdirSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { assertLifecycleToken, rejectionText } from "@cotal-ai/core";

/** A seat's working folder and the lifecycle it was launched under. */
interface SeatFolder { cwd: string; lifecycleUid: string }

/** Why a seat cannot be placed in a folder on a Manager with `agentFolders`: that folder is the
 *  Manager's root or below it, which holds the Manager's own state. */
export const MANAGER_STATE_REFUSAL = "it is this Manager's private state folder or inside it: pass a folder outside it, or leave cwd out for a folder of the agent's own";

/** Whether `path` is neither `root` nor below it. Both are compared as given, so pass realpaths. */
export function isOutside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}

/** The folder a seat of `lifecycleUid` gets under `root`, for making it and for removing it. */
const folderFor = (root: string, lifecycleUid: string): string => join(realpathSync(root), assertLifecycleToken(lifecycleUid));

/** Make the private folder a seat launched with no `cwd` works in, under `root`. It is named for the
 *  lifecycle: a restart, a wake or a resume of that lifecycle returns to it through the recorded
 *  launch, and a later seat that reuses the name gets a new one. The uid is fresh, so an entry that
 *  already holds its name is not this seat's and is refused. */
export function makeAgentFolder(root: string, lifecycleUid: string): string {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const dir = folderFor(root, lifecycleUid);
  mkdirSync(dir, { mode: 0o700 });
  return dir;
}

/** Remove the folder {@link makeAgentFolder} made for this seat's lifecycle once it has ended, if
 *  the folder holds nothing. Anything the agent or a person wrote there keeps the whole folder, and
 *  `rmdir` decides that on the filesystem itself. A folder the launch named is never touched. */
export function removeEmptyAgentFolder(root: string | undefined, seat: SeatFolder): void {
  if (root === undefined) return;
  try {
    if (seat.cwd !== folderFor(root, seat.lifecycleUid)) return;
    rmdirSync(seat.cwd);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOTEMPTY" && code !== "EEXIST" && code !== "ENOENT")
      console.error(`could not remove the agent folder ${seat.cwd}: ${rejectionText(error)}`);
  }
}
