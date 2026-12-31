import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";

/** The text of a private regular file of this user, or undefined for any other. */
export function readOwnedPrivateFile(path: string, reportMissing = false): string | undefined {
  return readOwnedPrivateFileBytes(path, reportMissing)?.toString("utf8");
}

/** Hash and parse the exact bytes when the file is a pinned launch input. */
export function readOwnedPrivateFileBytes(path: string, reportMissing = false): Buffer | undefined {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (reportMissing && (error as NodeJS.ErrnoException).code === "ENOENT") throw error;
    return undefined;
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) return undefined;
    if (process.platform !== "win32") {
      if (info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) return undefined;
    }
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}
