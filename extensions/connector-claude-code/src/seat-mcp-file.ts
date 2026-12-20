/**
 * The seat MCP file of a Claude Code seat Cotal launches (SPEC 13.22, revision 17): Cotal's record
 * of the servers the owner saved for this seat. It lives in the seat's private store, which belongs
 * to its lifecycle and is removed with it, so a change never reaches the person's own Claude config,
 * another seat, or a later seat of the same name. Claude Code never reads it: each launch passes a
 * checked copy (`seat-mcp-launch.ts`).
 *
 * The file is private to the computer account, not to Cotal. Other processes of that account can
 * change it, so every read checks it again: each folder from `seat-stores` down is a real folder this
 * user owns that no group or other user can write, the seat's own folder is 0700, and the file is a
 * regular file this user owns, 0600, with one link, at most 256 KiB and 256 entries. Anything else
 * is refused, never repaired. The one writer is the locked write below: compact JSON in an exclusive
 * temporary file, flushed, renamed over the file when the file is still the one it read, then the
 * folder flushed. Saved changes are not offered on Windows.
 */
import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, renameSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { acquireLock } from "@cotal-ai/core/advisory-lock";
import { createPrivateRecord } from "@cotal-ai/core/secret-fs";
import { seatStoreDir } from "@cotal-ai/core/seat-store";

/** The seat file is at most this many bytes, checked before a write as well as at each read. */
export const SEAT_MCP_FILE_MAX_BYTES = 256 * 1024;
/** The seat file holds at most this many entries, checked like the size: at each read, and before a
 *  write that would add one. */
export const SEAT_MCP_FILE_MAX_ENTRIES = 256;
const FILE_NAME = "claude-mcp.json";
/** Fixed text for a store or file Cotal will not use. */
export const SEAT_MCP_UNSAFE = "This seat's saved MCP file or its folder is not private, or the file cannot be read; on the agent's computer, remove the file or make its folders private to that user";
export const SEAT_MCP_WINDOWS = "Saved MCP servers are not offered on Windows";

/** A store or file that fails the checks. Nothing was written. */
export class SeatMcpUnsafe extends Error {
  override readonly name = "SeatMcpUnsafe";
  constructor() { super(SEAT_MCP_UNSAFE); }
}

/** Whether this platform offers saved servers. */
export function seatMcpSupported(): boolean {
  return process.platform !== "win32";
}

/** The seat file's path under the seat's private store, or undefined when the launch has none. */
export function seatMcpPath(workspaceRoot: string | undefined, lifecycleUid: string | undefined): string | undefined {
  if (!workspaceRoot || !lifecycleUid) return undefined;
  return join(seatStoreDir(workspaceRoot, lifecycleUid), FILE_NAME);
}

/** The servers a file holds, in an object with no prototype, the digest of its bytes and its identity.
 *  A missing file is an empty record. An entry's value is not checked here: each is judged on its own
 *  where it is used, so one bad entry costs only itself. */
export interface SeatMcpSnapshot {
  readonly servers: Record<string, unknown>;
  readonly digest: string;
  readonly identity: string;
}

const EMPTY_DIGEST = "absent";

function empty(): SeatMcpSnapshot {
  return { servers: Object.create(null) as SeatMcpSnapshot["servers"], digest: EMPTY_DIGEST, identity: EMPTY_DIGEST };
}

/** The store folders a seat file sits in: `seat-stores`, then the seat's own folder. */
function storeChain(path: string): [string, string] {
  const store = dirname(resolve(path));
  return [dirname(store), store];
}

/** Whether `dir` is a real folder this user owns whose mode has none of `forbidden`; undefined when
 *  missing. Replacing or redirecting an entry needs write access, which is what the shared folder's
 *  check guards; the seat's own folder is private outright. */
function guardedDir(dir: string, forbidden: number): boolean | undefined {
  let info;
  try { info = lstatSync(dir); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new SeatMcpUnsafe();
  }
  return info.isDirectory() && !info.isSymbolicLink() && info.uid === process.getuid!() && (info.mode & forbidden) === 0;
}

/** `seat-stores` may be readable by others (OpenCode makes it 0755) but never writable by them. */
const FORBIDDEN = [0o022, 0o077] as const;

/** Check the store chain. Answers false when a folder is missing; throws when one is not private. */
function chainPresent(path: string): boolean {
  for (const [i, dir] of storeChain(path).entries()) {
    const ok = guardedDir(dir, FORBIDDEN[i]!);
    if (ok === undefined) return false;
    if (!ok) throw new SeatMcpUnsafe();
  }
  return true;
}

/** Make the missing store folders 0700, one at a time, then check the whole chain. */
function ensureChain(path: string): void {
  const [stores] = storeChain(path);
  mkdirSync(dirname(stores), { recursive: true, mode: 0o700 });
  // In order, so nothing is made beneath a folder that fails its check, a link included.
  for (const [i, dir] of storeChain(path).entries()) {
    const ok = guardedDir(dir, FORBIDDEN[i]!);
    if (ok === false) throw new SeatMcpUnsafe();
    if (ok) continue;
    try { mkdirSync(dir, { mode: 0o700 }); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw new SeatMcpUnsafe(); }
  }
  if (!chainPresent(path)) throw new SeatMcpUnsafe();
}

function readAll(fd: number, size: number): Buffer {
  const buf = Buffer.alloc(size);
  let read = 0;
  while (read < size) {
    const n = readSync(fd, buf, read, size - read, read);
    if (n === 0) break;
    read += n;
  }
  return buf.subarray(0, read);
}

/** The server map of a parsed file, copied into an object with no prototype. */
function serverMap(bytes: Buffer): SeatMcpSnapshot["servers"] {
  let parsed: unknown;
  try { parsed = JSON.parse(bytes.toString("utf8")); } catch { throw new SeatMcpUnsafe(); }
  const servers = (parsed as { mcpServers?: unknown } | null)?.mcpServers;
  if (typeof servers !== "object" || servers === null || Array.isArray(servers)) throw new SeatMcpUnsafe();
  if (Object.keys(servers).length > SEAT_MCP_FILE_MAX_ENTRIES) throw new SeatMcpUnsafe();
  const out = Object.create(null) as SeatMcpSnapshot["servers"];
  for (const [name, entry] of Object.entries(servers)) out[name] = entry;
  // The cap also holds for the form a write produces, so removing an entry can never take a readable
  // file over it: an exponent such as 1e20 re-encodes as 21 digits.
  // A file whose compact form Cotal cannot produce (nesting deep enough to make the encoder throw) can
  // be neither written nor removed from, so it is refused whole like an oversized one.
  let compact: string;
  try { compact = JSON.stringify({ mcpServers: out }); } catch { throw new SeatMcpUnsafe(); }
  if (Buffer.byteLength(compact) > SEAT_MCP_FILE_MAX_BYTES) throw new SeatMcpUnsafe();
  return out;
}

/** Read the file after checking its folders, on the open descriptor: a regular file this user owns,
 *  no group or other bits, one link, within the cap in its own bytes and in the compact form a write
 *  produces. Throws {@link SeatMcpUnsafe} otherwise. */
export function readSeatMcp(path: string): SeatMcpSnapshot {
  if (!seatMcpSupported()) throw new SeatMcpUnsafe();
  const absent = empty();
  if (!chainPresent(path)) return absent;
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return absent;
    throw new SeatMcpUnsafe();
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.uid !== process.getuid!() || (info.mode & 0o077) !== 0 || info.nlink !== 1 || info.size > SEAT_MCP_FILE_MAX_BYTES)
      throw new SeatMcpUnsafe();
    const bytes = readAll(fd, info.size);
    const digest = createHash("sha256").update(bytes).digest("hex");
    return { servers: serverMap(bytes), digest, identity: `${info.dev}:${info.ino}:${bytes.length}:${digest}` };
  } finally {
    closeSync(fd);
  }
}

/** Hold the seat file's lock while `run` reads or writes it. */
export function withSeatMcpLock<T>(path: string, run: () => T): T {
  const lock = acquireLock(`${path}.lock`, { waitMs: 2_000, label: "the seat's MCP file" });
  try { return run(); } finally { lock.release(); }
}

/** Read the file under its lock, as a launch does. A missing store is an empty record and is not made. */
export function readSeatMcpLocked(path: string): SeatMcpSnapshot {
  if (!seatMcpSupported()) throw new SeatMcpUnsafe();
  if (!chainPresent(path)) return empty();
  return withSeatMcpLock(path, () => readSeatMcp(path));
}

function flush(path: string, flags: number): void {
  const fd = openSync(path, flags);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** What a write answers: the snapshot read back after the rename, or undefined when that read failed. */
export interface SeatMcpWrite { readonly after?: SeatMcpSnapshot }

export interface SeatMcpWriteHooks {
  /** Runs on the snapshot read under the lock and may refuse. */
  check(before: SeatMcpSnapshot): void;
  /** Runs immediately before the rename. */
  fence(): void;
  busy(): Error;
  full(): Error;
}

/**
 * Change one entry of the seat file: set `name` to `entry`, or remove it when `entry` is undefined.
 * The new file is measured against the cap before anything is written, then written to an exclusive
 * temporary file and flushed. The write is refused `busy` when the file is no longer the one read
 * (device, inode, size and digest). Once the rename is done the new bytes are published, so nothing
 * after it throws: a failed read back answers no snapshot, and a failed cleanup is ignored.
 */
export function writeSeatMcp(path: string, name: string, entry: Record<string, unknown> | undefined, hooks: SeatMcpWriteHooks): SeatMcpWrite {
  if (!seatMcpSupported()) throw new SeatMcpUnsafe();
  ensureChain(path);
  const dir = dirname(path);
  return withSeatMcpLock(path, () => {
    const before = readSeatMcp(path);
    hooks.check(before);
    const servers = Object.assign(Object.create(null), before.servers) as SeatMcpSnapshot["servers"];
    if (entry === undefined) delete servers[name];
    else servers[name] = entry;
    // Compact, so a write never grows the file by reformatting what it already holds.
    const body = Buffer.from(JSON.stringify({ mcpServers: servers }));
    if (body.length > SEAT_MCP_FILE_MAX_BYTES || Object.keys(servers).length > SEAT_MCP_FILE_MAX_ENTRIES) throw hooks.full();
    const temp = join(dir, `.${FILE_NAME}.${randomBytes(8).toString("hex")}.tmp`);
    createPrivateRecord(temp, body);
    let renamed = false;
    try {
      flush(temp, constants.O_RDWR);
      if (readSeatMcp(path).identity !== before.identity) throw hooks.busy();
      hooks.fence();
      renameSync(temp, path);
      renamed = true;
    } finally {
      if (!renamed) try { rmSync(temp, { force: true }); } catch { /* the refusal stands */ }
    }
    try { flush(dir, constants.O_RDONLY); } catch { return {}; }
    try { return { after: readSeatMcp(path) }; } catch { return {}; }
  });
}
