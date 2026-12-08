/**
 * `list-files` and `read-file`: read-only views of the folders this Manager started a seat in, for
 * the owner it runs for. A request names a launch folder and a path relative to it. Symlinks resolve
 * before any check, a target outside the folder or inside a denied directory is refused, and a file
 * is served only as UTF-8 text, one bounded page at a time. No reply names a path the caller did not
 * send.
 */
import { constants, type Stats } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { EpEnvelopeError, type EpCaller, type EpErrorCode } from "@cotal-ai/core";
import { FILE_PAGE_MAX_BYTES, FILE_REFUSAL_DETAIL } from "./file-reads-contract.js";
import type { ExecutionRuntime } from "./runtime/index.js";

/** A file larger than this is refused `too-large`. */
export const FILE_READ_MAX_BYTES = 16 * 1024 * 1024;
const LIST_DEFAULT = 200;
/** Directories no read enters, matched without case on the canonical path. */
const DENIED_DIRECTORIES = new Set([".cotal", ".ssh", ".gnupg", ".aws"]);
/** C0 and C1 controls other than tab, LF and CR. */
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/;
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

export type FileRefusal = "not-found" | "outside-folder" | "denied" | "binary" | "too-large";
const REFUSAL_CODES: Record<FileRefusal, EpErrorCode> = {
  "not-found": "not-found", "outside-folder": "permission-denied", denied: "permission-denied", binary: "failed-precondition", "too-large": "failed-precondition",
};

type FileEntry = { name: string; kind: "file" | "directory" | "symlink" | "other"; size: number; modifiedAt: string };
export type ListFilesOutput = { path: string; entries: FileEntry[]; truncated: boolean; nextCursor?: string };
export type ReadFileOutput = { path: string; size: number; offset: number; text: string; truncated: boolean };

/** The segments of a caller's relative path, or why its shape alone is refused: an absolute path or
 *  a `..` segment reaches outside the folder, and a NUL names nothing. `.` is the folder itself. */
export function relativeSegments(path: string): string[] | FileRefusal {
  if (path.includes("\0")) return "not-found";
  if (isAbsolute(path)) return "outside-folder";
  const segments = path.split(sep === "\\" ? /[\\/]/ : "/").filter((s) => s !== "" && s !== ".");
  return segments.includes("..") ? "outside-folder" : segments;
}

/** The decision on one canonical target: the folder must be one this Manager launched a seat in, the
 *  target must stay inside it after symlinks resolve, and no directory on its canonical path may be
 *  denied. Pure: the caller resolves both paths. */
export function judgeTarget(folder: string, launched: boolean, target: string): FileRefusal | undefined {
  if (!launched) return "outside-folder";
  const inside = relative(folder, target);
  if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) return "outside-folder";
  return target.split(sep).some((s) => DENIED_DIRECTORIES.has(s.toLowerCase())) ? "denied" : undefined;
}

/** One page's text, or `binary` for invalid UTF-8 or a control character other than tab, LF and CR.
 *  A page that ends inside a character before the end of the file stops before that character, and
 *  one that starts inside a character is `mid-character`. */
export function pageText(bytes: Uint8Array, atStart: boolean, atEnd: boolean): string | "binary" | "mid-character" {
  if (!atStart && bytes.length > 0 && (bytes[0]! & 0xc0) === 0x80) return "mid-character";
  const end = atEnd ? bytes.length : characterBoundary(bytes);
  let text: string;
  try {
    text = UTF8.decode(bytes.subarray(0, end));
  } catch {
    return "binary";
  }
  return CONTROL.test(text) ? "binary" : text;
}

/** Where the last complete character ends: the length, or the start of a character cut short. */
function characterBoundary(bytes: Uint8Array): number {
  for (let i = bytes.length - 1; i >= 0 && i >= bytes.length - 4; i--) {
    const b = bytes[i]!;
    if ((b & 0xc0) === 0x80) continue;
    const width = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : b >= 0xc0 ? 2 : 1;
    return i + width <= bytes.length ? bytes.length : i;
  }
  return bytes.length;
}

const refusal = (reason: FileRefusal, message: string) =>
  new EpEnvelopeError(REFUSAL_CODES[reason], message, [{ kind: FILE_REFUSAL_DETAIL, reason }], "not-executed");

/** A filesystem error as a refusal. Its own text names host paths, so it stays in this host's log. */
function fsRefusal(error: unknown, what: string, command: string): EpEnvelopeError {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP" || code === "ENAMETOOLONG" || code === "ENXIO") return refusal("not-found", `${what} is not found (${command})`);
  if (code === "EACCES" || code === "EPERM") return refusal("denied", `${what} is not readable on this host (${command})`);
  console.error(`! ${command}: ${(error as Error).message}`);
  return new EpEnvelopeError("unavailable", `${what} could not be read on this host; the reason is in this Manager's log (${command})`, undefined, "not-executed");
}

function entryOf(name: string, info: Stats): FileEntry {
  const kind = info.isFile() ? "file" : info.isDirectory() ? "directory" : info.isSymbolicLink() ? "symlink" : "other";
  return { name, kind, size: kind === "file" ? info.size : 0, modifiedAt: info.mtime.toISOString() };
}

/** Insert `name` into the ascending `names`, keeping at most `limit`. True when one was dropped. */
function keepSmallest(names: string[], name: string, limit: number): boolean {
  let lo = 0, hi = names.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (names[mid]! < name) lo = mid + 1; else hi = mid; }
  if (lo >= limit) return true;
  names.splice(lo, 0, name);
  if (names.length <= limit) return false;
  names.pop();
  return true;
}

/** Serves `list-files` and `read-file`. Holds no state: the launch folders and the connection's
 *  payload bound are read at each request. */
export class FileReads {
  constructor(private readonly host: {
    /** The owner this Manager runs for, or undefined when it runs for no single signed-in owner. */
    owner: () => string | undefined;
    runtime: () => Pick<ExecutionRuntime, "kind" | "spawnDelegated">;
    /** Whether this instance started a seat in a canonical folder. */
    launched: (folder: string) => boolean;
    /** The serving connection's `max_payload`, or undefined while it is not connected. */
    maxPayload: () => number | undefined;
  }) {}

  /** The same owner check as `harness-sessions`, on a runtime that runs seats on this host. */
  private admit(caller: EpCaller, command: string): void {
    const owner = this.host.owner();
    if (owner === undefined)
      throw new EpEnvelopeError("unimplemented", `this Manager runs for no single signed-in owner, so it reads no files (${command})`, undefined, "not-executed");
    if (caller.owner !== owner)
      throw new EpEnvelopeError("permission-denied", `files on this Manager are read only for the owner it runs for (${command})`, undefined, "not-executed");
    const runtime = this.host.runtime();
    if (runtime.spawnDelegated)
      throw new EpEnvelopeError("unimplemented", `runtime "${runtime.kind}" starts seats outside this host, so this Manager reads no files (${command})`, undefined, "not-executed");
  }

  /** The bytes one reply may carry: a quarter of the connection's `max_payload`, at most 256 KiB, so
   *  the JSON reply, which escapes at most one byte in two, fits with its envelope. */
  private pageBytes(command: string): number {
    const max = this.host.maxPayload();
    if (max === undefined || !Number.isSafeInteger(max) || max < 64)
      throw new EpEnvelopeError("unavailable", `the serving connection reports no usable max_payload (${command})`, undefined, "not-executed");
    return Math.min(FILE_PAGE_MAX_BYTES, Math.floor(max / 4));
  }

  /** Resolve `cwd` and `path` to a canonical target inside a launch folder, or refuse. */
  private async locate(cwd: string, path: string, command: string): Promise<string> {
    const shown = JSON.stringify(path);
    const segments = relativeSegments(path);
    if (segments === "not-found") throw refusal(segments, `path ${shown} is not found (${command})`);
    if (typeof segments === "string") throw refusal(segments, `path ${shown} must be relative to cwd, without ".." (${command})`);
    const notLaunched = refusal("outside-folder", `cwd ${JSON.stringify(cwd)} is not a folder this Manager started an agent in (${command})`);
    if (!isAbsolute(cwd) || cwd.includes("\0")) throw notLaunched;
    let folder: string;
    try {
      folder = await realpath(cwd);
    } catch (e) {
      if (!this.host.launched(cwd)) throw notLaunched;
      throw fsRefusal(e, `cwd ${JSON.stringify(cwd)}`, command);
    }
    if (!this.host.launched(folder)) throw notLaunched;
    let target: string;
    try {
      target = await realpath(join(folder, ...segments));
    } catch (e) {
      throw fsRefusal(e, `path ${shown}`, command);
    }
    const refused = judgeTarget(folder, true, target);
    if (refused === "outside-folder") throw refusal(refused, `path ${shown} resolves outside cwd (${command})`);
    if (refused) throw refusal(refused, `path ${shown} is inside a directory this Manager never reads (${command})`);
    return target;
  }

  /** Serve one `list-files` request: a page of entries in name order, after `cursor`. */
  async list(args: Record<string, unknown>, caller: EpCaller): Promise<ListFilesOutput> {
    this.admit(caller, "list-files");
    const budget = this.pageBytes("list-files");
    const path = typeof args.path === "string" ? args.path : ".";
    const target = await this.locate(String(args.cwd), path, "list-files");
    const after = typeof args.cursor === "string" ? Buffer.from(args.cursor, "base64url").toString("utf8") : undefined;
    const limit = typeof args.limit === "number" ? args.limit : LIST_DEFAULT;
    const names: string[] = [];
    let more = false;
    try {
      for await (const entry of await opendir(target)) {
        if (args.includeHidden !== true && entry.name.startsWith(".")) continue;
        if (after !== undefined && entry.name <= after) continue;
        if (keepSmallest(names, entry.name, limit)) more = true;
      }
    } catch (e) {
      throw fsRefusal(e, `path ${JSON.stringify(path)}`, "list-files");
    }
    const entries: FileEntry[] = [];
    let bytes = 0, last: string | undefined;
    for (const name of names) {
      let info: Stats;
      try {
        info = await lstat(join(target, name));
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ENOTDIR") { last = name; continue; }
        throw fsRefusal(e, `path ${JSON.stringify(path)}`, "list-files");
      }
      const entry = entryOf(name, info);
      bytes += Buffer.byteLength(JSON.stringify(entry)) + 1;
      if (bytes > budget) { more = true; break; }
      entries.push(entry);
      last = name;
    }
    if (more && last === undefined)
      throw new EpEnvelopeError("resource-exhausted", "the first entry does not fit in one reply on this connection (list-files)", undefined, "not-executed");
    return { path, entries, truncated: more, ...(more ? { nextCursor: Buffer.from(last!, "utf8").toString("base64url") } : {}) };
  }

  /** Serve one `read-file` request: one page of UTF-8 text from `offset`. */
  async read(args: Record<string, unknown>, caller: EpCaller): Promise<ReadFileOutput> {
    this.admit(caller, "read-file");
    const page = Math.min(this.pageBytes("read-file"), typeof args.length === "number" ? args.length : FILE_PAGE_MAX_BYTES);
    const path = String(args.path), shown = JSON.stringify(path);
    const target = await this.locate(String(args.cwd), path, "read-file");
    const offset = typeof args.offset === "number" ? args.offset : 0;
    let file;
    try {
      file = await open(target, OPEN_FLAGS);
    } catch (e) {
      throw fsRefusal(e, `path ${shown}`, "read-file");
    }
    try {
      const info = await file.stat();
      if (!info.isFile()) throw refusal("not-found", `path ${shown} is not a file (read-file)`);
      if (info.size > FILE_READ_MAX_BYTES) throw refusal("too-large", `path ${shown} is larger than ${FILE_READ_MAX_BYTES} bytes (read-file)`);
      if (offset > info.size) throw new EpEnvelopeError("bad-request", `offset ${offset} is past the end of ${shown} (read-file)`, undefined, "not-executed");
      const bytes = Buffer.alloc(Math.min(page, info.size - offset));
      const { bytesRead } = await file.read(bytes, 0, bytes.length, offset);
      const text = pageText(bytes.subarray(0, bytesRead), offset === 0, offset + bytesRead >= info.size);
      if (text === "binary") throw refusal("binary", `path ${shown} is not UTF-8 text (read-file)`);
      if (text === "mid-character") throw new EpEnvelopeError("bad-request", `offset ${offset} falls inside a character of ${shown} (read-file)`, undefined, "not-executed");
      return { path, size: info.size, offset, text, truncated: offset + Buffer.byteLength(text) < info.size };
    } catch (e) {
      if (e instanceof EpEnvelopeError) throw e;
      throw fsRefusal(e, `path ${shown}`, "read-file");
    } finally {
      await file.close();
    }
  }
}
