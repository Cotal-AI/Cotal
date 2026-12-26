import { createHash } from "node:crypto";
import { lstatSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SUN_PATH_MAX_BYTES } from "@cotal-ai/connector-core/relay";

type Kind = "wake" | "cmd";

/** Where this user's sockets of one kind can be: a folder in the temp folder and, for a temp folder whose
 *  path leaves no room for a socket, one in `/tmp`. That one is named after the temp folder, so sessions
 *  with different temp folders never share it. */
function candidates(kind: Kind): { own: string; short: string } {
  const name = `cotal-claude-${kind}-${process.getuid!()}`;
  const mark = createHash("sha256").update(tmpdir()).digest("hex").slice(0, 12);
  return { own: join(tmpdir(), name), short: join("/tmp", `${name}-${mark}`) };
}

function isPrivate(dir: string): boolean {
  const st = lstatSync(dir, { throwIfNoEntry: false });
  return st !== undefined && st.isDirectory() && st.uid === process.getuid!() && (st.mode & 0o077) === 0;
}

function privateFolder(dir: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!isPrivate(dir)) throw new Error(`${dir} is not a private directory of this user's`);
  return dir;
}

/** The private folder for a socket called `name`: in the temp folder, unless its path is too long there. */
export function socketFolder(kind: Kind, name: string): string {
  const { own, short } = candidates(kind);
  return privateFolder(Buffer.byteLength(join(own, name)) <= SUN_PATH_MAX_BYTES ? own : short);
}

/** The folders a reader looks in. It can't work out which one a server took, because that depends on the
 *  length of the server's process id. */
export function socketFolders(kind: Kind): string[] {
  const { own, short } = candidates(kind);
  return isPrivate(short) ? [privateFolder(own), short] : [privateFolder(own)];
}
