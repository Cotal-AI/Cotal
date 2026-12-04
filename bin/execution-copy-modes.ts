import { chmodSync, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";

/** Node before 24.22 applies the process umask to directories made by recursive cpSync.
 * Normalize a fresh copy without following links or changing the validated source. */
export function protectExecutionCopy(path: string, shared: boolean): void {
  const info = lstatSync(path);
  if (info.isSymbolicLink()) return;
  const mode = (info.mode & 0o7755) | (shared ? (info.isDirectory() || (info.mode & 0o100) !== 0 ? 0o055 : 0o044) : 0);
  if (mode !== (info.mode & 0o7777)) chmodSync(path, mode);
  if (info.isDirectory()) for (const name of readdirSync(path)) protectExecutionCopy(join(path, name), shared);
}
