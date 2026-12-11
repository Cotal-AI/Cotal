import { mkdirSync, realpathSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { assertLifecycleToken, rejectionText } from "@cotal-ai/core";

/** A seat's working folder and the lifecycle it was launched under. */
interface SeatFolder { cwd: string; lifecycleUid: string }

/** Make the private folder a seat launched with no `cwd` works in, under `root`. It is named for the
 *  lifecycle: a restart, a wake or a resume of that lifecycle returns to it through the recorded
 *  launch, and a later seat that reuses the name gets a new one. The uid is fresh, so an entry that
 *  already holds its name is not this seat's and is refused. */
export function makeAgentFolder(root: string, lifecycleUid: string): string {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const dir = join(realpathSync(root), assertLifecycleToken(lifecycleUid));
  mkdirSync(dir, { mode: 0o700 });
  return dir;
}

/** Remove the folder {@link makeAgentFolder} made for this seat's lifecycle once it has ended, if
 *  the folder holds nothing. Anything the agent or a person wrote there keeps the whole folder, and
 *  `rmdir` decides that on the filesystem itself. A folder the launch named is never touched. */
export function removeEmptyAgentFolder(root: string | undefined, seat: SeatFolder): void {
  if (root === undefined) return;
  try {
    if (seat.cwd !== join(realpathSync(root), seat.lifecycleUid)) return;
    rmdirSync(seat.cwd);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOTEMPTY" && code !== "EEXIST" && code !== "ENOENT")
      console.error(`could not remove the agent folder ${seat.cwd}: ${rejectionText(error)}`);
  }
}
