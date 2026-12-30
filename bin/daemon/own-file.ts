import { closeSync, constants, fsyncSync, lstatSync, openSync } from "node:fs";
import { dirname, join } from "node:path";
import { windowsDirSecurity, windowsUserSid } from "@cotal-ai/seat";
import { protectedLocalDirectory, readLocalRecordSource } from "@cotal-ai/workspace";
import { checkDir } from "./endpoint.js";

/** Read one file of this account's own so that nothing else can stand in for it: nobody else may change its folder, and it is a plain file of
 *  this account with one name. Undefined where there is none. Anything else throws, `refusal` where nothing more is known. */
export function readOwnFile(dir: string, name: string, what: string, refusal: string) {
  const path = join(dir, name);
  const before = lstatSync(path, { throwIfNoEntry: false });
  if (!before) return undefined;
  protectedLocalDirectory(dir, what);
  if (process.platform === "win32") checkDir(dir);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1) throw new Error(refusal);
  if (process.platform === "win32") {
    const security = windowsDirSecurity(path);
    const user = windowsUserSid();
    const trusted = new Set([user, "S-1-5-18", "S-1-5-32-544"]);
    if (security.reparse || security.directory || security.owner !== user || !security.aces
      || security.aces.some(ace => ace.type !== 1 && (ace.type !== 0 || !ace.sid || (ace.mask !== 0 && !trusted.has(ace.sid))))) throw new Error(refusal);
  }
  const bytes = readLocalRecordSource(path, 4 * 1024 * 1024, true);
  const after = lstatSync(path);
  if (!bytes || before.dev !== after.dev || before.ino !== after.ino || before.ctimeMs !== after.ctimeMs || after.nlink !== 1) throw new Error(refusal);
  return { path, bytes, stat: after };
}

export type OwnFile = NonNullable<ReturnType<typeof readOwnFile>>;

/** Whether two reads saw the same file with the same content. */
export const sameOwnFile = (a: OwnFile, b: OwnFile): boolean =>
  a.stat.dev === b.stat.dev && a.stat.ino === b.stat.ino && a.stat.ctimeMs === b.stat.ctimeMs && a.bytes.equals(b.bytes);

/** Flush a written record and its folder, so a power cut can't bring back the record before it.
 *  The file opens read-write: Windows flushes a file only through a handle that can write to it.
 *  A folder can be opened only read-only, and only off Windows, whose rename is written through. */
export function flushRecord(file: string): void {
  const sync = (path: string, flags: number) => { const fd = openSync(path, flags); try { fsyncSync(fd); } finally { closeSync(fd); } };
  sync(file, constants.O_RDWR);
  if (process.platform !== "win32") sync(dirname(file), constants.O_RDONLY);
}
