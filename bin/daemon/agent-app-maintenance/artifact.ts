/** Exact file identity for an agent app's installed artifacts. Update and removal compare what is on
 *  disk now with what was checked a moment ago or recorded at install, and refuse on any difference. */
import { createHash } from "node:crypto";
import { createReadStream, lstatSync, readFileSync, type Stats } from "node:fs";

/** What names one file on disk. `sha256` is read only where a destructive step needs it. */
export interface FileIdentity {
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly sha256?: string;
}

/** A regular file, not a link, owned by this account and writable by nobody else. */
export function ownedFile(path: string): Stats | undefined {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat?.isFile() || !ownedBy(stat) || !privateWrites(stat)) return undefined;
  return stat;
}

/** A real directory, not a link, owned by this account and writable by nobody else. */
export function ownedDirectory(path: string): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return !!stat?.isDirectory() && ownedBy(stat) && privateWrites(stat);
}

function ownedBy(stat: Stats): boolean {
  const uid = process.getuid?.();
  return uid === undefined || stat.uid === uid;
}

/** No one but this account can write it. Group write is allowed only for this account's own private
 *  group, the default on Ubuntu and Fedora, where umask 002 leaves the makers' folders mode 775. */
function privateWrites(stat: Stats): boolean {
  if ((stat.mode & 0o002) !== 0) return false;
  if ((stat.mode & 0o020) === 0) return true;
  const uid = process.getuid?.(), gid = process.getgid?.();
  return uid !== undefined && stat.gid === gid && groupIsPrivate(stat.gid, uid);
}

/** The group has no listed members and is the primary group of this account only. Undefined data
 *  (a group from a directory service, unreadable files) counts as not private. */
export function groupIsPrivate(gid: number, uid: number, files = { group: "/etc/group", passwd: "/etc/passwd" }): boolean {
  let group: string, passwd: string;
  try { group = readFileSync(files.group, "utf8"); passwd = readFileSync(files.passwd, "utf8"); } catch { return false; }
  const entry = group.split("\n").map(line => line.split(":")).find(fields => fields.length >= 4 && Number(fields[2]) === gid);
  if (!entry || entry[3]!.trim() !== "") return false;
  const primary = passwd.split("\n").map(line => line.split(":")).filter(fields => fields.length >= 4 && Number(fields[3]) === gid);
  return primary.length === 1 && Number(primary[0]![2]) === uid;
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
