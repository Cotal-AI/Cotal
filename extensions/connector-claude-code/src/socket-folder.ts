import { lstatSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The longest socket path macOS takes, in bytes. Linux takes 107. */
const LONGEST_PATH = 103;
/** The longest socket name in these folders: two process ids and the ending of the native socket. */
const LONGEST_NAME = "4194304-4194304.sock.native";

/** This user's private folder for one kind of session socket: in the temp folder, or in `/tmp` when the
 *  temp folder's path leaves too little room for a socket name. A server and its readers each work this
 *  out, so it does not depend on a process id. */
export function socketFolder(kind: "wake" | "cmd"): string {
  const uid = process.getuid!();
  const name = `cotal-claude-${kind}-${uid}`;
  const fits = Buffer.byteLength(join(tmpdir(), name, LONGEST_NAME)) <= LONGEST_PATH;
  const dir = join(fits ? tmpdir() : "/tmp", name);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.uid !== uid || (st.mode & 0o077) !== 0) throw new Error(`${dir} is not a private directory of this user's`);
  return dir;
}
