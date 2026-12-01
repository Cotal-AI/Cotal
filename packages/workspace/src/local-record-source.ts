import { accessSync, closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { CommandFailure } from "./output.js";
import { localWriterGapWin32, writerGapThrough } from "./windows-writer-check.js";
import type { WindowsSecurity } from "./windows-writer-gap.js";

/** The reader a decision cell stands in for the shipped Windows binding. Production calls pass none. */
export type WindowsWriterRead = (path: string) => WindowsSecurity;
let windowsWriterRead: WindowsWriterRead | undefined;
/** One cell at a time. The reader is restored when the cell returns, including on a throw. */
export function withWindowsWriterRead<T>(read: WindowsWriterRead | undefined, body: () => T): T {
  const previous = windowsWriterRead;
  windowsWriterRead = read;
  try { return body(); } finally { windowsWriterRead = previous; }
}

export function windowsGap(path: string): { path: string; reason: string } | undefined {
  return windowsWriterRead ? writerGapThrough(path, windowsWriterRead, () => "S-1-5-21-1-2-3-1001") : localWriterGapWin32(path);
}

export const LOCAL_INPUT_LIMIT = 256 * 1024;

/**
 * How local records are protected. `posix` checks the owner and the mode and refuses links, and
 * opens without following a link or blocking. `windows-acl` is the model Cotal already uses for
 * private files on Windows: a private file or directory gets an access list for this user, SYSTEM
 * and Administrators when Cotal creates it (core `hardenPrivate`). Windows has no POSIX owner or
 * mode. A folder Cotal did not just create is checked by the Windows writer check, which refuses a
 * link, another account that can write, and a folder it cannot read.
 */
export type LocalRecordAccess = "posix" | "windows-acl";

/** This platform's existing local-record protection model, or undefined when required POSIX primitives are unavailable. */
export function localRecordAccess(platform: NodeJS.Platform = process.platform): LocalRecordAccess | undefined {
  if (platform === "win32") return "windows-acl";
  return process.getuid !== undefined && constants.O_NOFOLLOW !== undefined && constants.O_NONBLOCK !== undefined ? "posix" : undefined;
}

/** Require the existing protection model, never substituting weaker access. */
export function requireLocalRecordAccess(): LocalRecordAccess {
  const access = localRecordAccess();
  if (!access) throw new CommandFailure("refused", "UNSUPPORTED", "protected workstation file access is not available on this platform in this author preview; no weaker file access was substituted");
  return access;
}

/** The first folder on the way to `path` that this account may not search, or undefined when all are searchable. */
export function unsearchableFolder(path: string): string | undefined {
  const folders: string[] = [];
  for (let dir = dirname(resolve(path)); ; dir = dirname(dir)) {
    folders.unshift(dir);
    if (dirname(dir) === dir) break;
  }
  for (const dir of folders) {
    try { accessSync(dir, constants.X_OK); } catch { return dir; }
  }
  return undefined;
}

/** `path` as one POSIX shell word, quoted when a shell would split or expand it. */
export const shellPath = (path: string) => /^[A-Za-z0-9_./+-]+$/.test(path) ? path : `'${path.replace(/'/g, `'\\''`)}'`;

/** Establish a regular descriptor, then read only bounded bytes. POSIX opens nonblocking and
 *  without following a link, and checks a private file's owner and mode. On Windows a private file
 *  is refused when another local account could write it or the folders above it, or when that check
 *  cannot be read. The open itself still follows the platform's own open. */
export function readLocalRecordSource(path: string, limit = LOCAL_INPUT_LIMIT, privateFile = false): Buffer | undefined {
  const access = requireLocalRecordAccess();
  const posix = access === "posix";
  if (privateFile && access === "windows-acl") {
    const gap = windowsGap(path);
    if (gap) throw new CommandFailure("refused", "PERMISSION_DENIED", `the saved local record ${gap.path || path} is not private to you: ${gap.reason}`, { remedy: "choose Reset folder", target: { path: gap.path || path } });
  }
  let fd: number;
  try { fd = openSync(path, posix ? constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK : constants.O_RDONLY); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return undefined;
    if (code === "EACCES" || code === "EPERM") {
      const folder = unsearchableFolder(path);
      throw new CommandFailure("refused", "PERMISSION_DENIED", folder ? `${folder} cannot be read by this account (${code}), so ${path} was not read` : `${path} cannot be read by this account (${code})`, { target: { path, ...(folder ? { folder } : {}) }, remedy: folder ? `make it readable by you, for example with chmod u+rx ${shellPath(folder)}` : `make it readable by you, for example with chmod u+r ${shellPath(path)}` });
    }
    throw new CommandFailure("refused", "PERMISSION_DENIED", posix ? `the local record source ${path} could not be opened without following links` : `the local record source ${path} could not be opened`, { target: { path } });
  }
  try {
    const before = fstatSync(fd);
    if (!before.isFile()) throw new CommandFailure("refused", "SCHEMA_INVALID", "local record input must be a regular file", { target: { path } });
    if (privateFile && posix && (before.uid !== process.getuid!() || (before.mode & 0o077) !== 0)) {
      // One refusal that separates the two ways a saved record stops being private: a file this
      // account owns but other accounts can read needs only its mode back, while a file another
      // account owns must be restored by that account, so nothing here changes it.
      const owned = before.uid === process.getuid!();
      throw new CommandFailure("refused", "PERMISSION_DENIED", `the saved local record ${path} is not owned and private`, {
        target: { path },
        remedy: owned
          ? `from the folder that holds it, run chmod 600 ${shellPath(path)}, then retry this command`
          : `the record needs to be restored with the correct owner: it is owned by uid ${before.uid}, not this account (uid ${process.getuid!()}), so it was not read or changed`,
      });
    }
    if (before.size > limit) throw new CommandFailure("refused", "SCHEMA_INVALID", "local record input exceeds its byte limit", { target: { path } });
    const bytes = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < bytes.length) { const count = readSync(fd, bytes, length, bytes.length - length, null); if (!count) break; length += count; }
    const after = fstatSync(fd);
    if (length > limit) throw new CommandFailure("refused", "SCHEMA_INVALID", "local record input exceeds its byte limit", { target: { path } });
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs)
      throw new CommandFailure("refused", "CONFLICT", "the local record source changed while it was read", { target: { path } });
    return bytes.subarray(0, length);
  } finally { closeSync(fd); }
}
