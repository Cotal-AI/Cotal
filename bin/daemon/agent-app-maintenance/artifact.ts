/** Exact file identity for an agent app's installed artifacts. Update and removal compare what is on
 *  disk now with what was checked a moment ago or recorded at install, and refuse on any difference. */
import { createHash } from "node:crypto";
import { createReadStream, lstatSync, type Stats } from "node:fs";

/** What names one file on disk. `sha256` is read only where a destructive step needs it. */
export interface FileIdentity {
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly sha256?: string;
}

/** A regular file, not a link, owned by this account and not writable by anyone else. */
export function ownedFile(path: string): Stats | undefined {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat?.isFile() || !ownedBy(stat) || (stat.mode & 0o022) !== 0) return undefined;
  return stat;
}

/** A real directory, not a link, owned by this account and not writable by anyone else. */
export function ownedDirectory(path: string): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return !!stat?.isDirectory() && ownedBy(stat) && (stat.mode & 0o022) === 0;
}

function ownedBy(stat: Stats): boolean {
  const uid = process.getuid?.();
  return uid === undefined || stat.uid === uid;
}

/** The cheap identity of an owned file: device, inode, size and modification time. */
export function quickIdentity(path: string): FileIdentity | undefined {
  const stat = ownedFile(path);
  return stat ? { dev: stat.dev, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs } : undefined;
}

/** The full identity, with the content digest. Undefined when the file changes while it is read. */
export async function fullIdentity(path: string, signal?: AbortSignal): Promise<FileIdentity | undefined> {
  const before = quickIdentity(path);
  if (!before) return undefined;
  const hash = createHash("sha256");
  try {
    for await (const chunk of createReadStream(path, { signal })) hash.update(chunk as Buffer);
  } catch { return undefined; }
  const after = quickIdentity(path);
  return after && sameQuick(before, after) ? { ...before, sha256: hash.digest("hex") } : undefined;
}

/** Same device, inode, size and modification time. */
export function sameQuick(a: FileIdentity, b: FileIdentity): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs;
}

/** Same file and same content. Both sides must carry a digest. */
export function sameFull(a: FileIdentity, b: FileIdentity): boolean {
  return sameQuick(a, b) && !!a.sha256 && a.sha256 === b.sha256;
}
