/**
 * The system updater's records as `cotal update` reads them: the two pointer files and the run files, each through one bounded read.
 * A pointer is split the way the desktop window's reader splits it (`desktop/src-tauri/src/linux_update_record.rs`): naming one
 * run, absent, broken (present but not one exact pointer: not a regular file, a symbolic link, more than 4096 bytes, or bytes that
 * are not the one form the worker writes), or unreadable (any other failure to open or read it). Of these, broken is a reason the
 * worker pauses on, as its own read of the file is; unreadable says nothing either way, since the worker reads as root. A run file
 * is its text when the read gives the whole file, and nothing otherwise.
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";

const MAX_BYTES = 4096;
const POINTER = /^\{"kind":"cotal-linux-package-update-pointer","schema":1,"run":"([0-9a-f]{32})"\}\n?$/;

export type PointerReading =
  | { readonly reading: "names"; readonly run: string }
  | { readonly reading: "absent" | "broken" | "unreadable" };

/** The file operations the read makes, so a cell can give a read that fails without changing a file's mode. */
export interface PointerIo {
  open(path: string): number;
  /** Whether the path itself, not followed, is something other than a regular file; it throws when the path cannot be looked up. */
  isOther(path: string): boolean;
  isFile(fd: number): boolean;
  /** Reads the next bytes, from where the last read ended, into `buffer`, and returns how many; 0 at the end of the file. */
  read(fd: number, buffer: Buffer): number;
  close(fd: number): void;
}

/** Opened non-blocking, so a FIFO is never waited on, and without following a link; once open, the type is read from the descriptor. */
const NODE_IO: PointerIo = {
  open: path => openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW),
  isOther: path => !lstatSync(path).isFile(),
  isFile: fd => fstatSync(fd).isFile(),
  read: (fd, buffer) => readSync(fd, buffer, 0, buffer.length, null),
  close: fd => closeSync(fd),
};

/** What a bounded read gave: the whole file's bytes, or which of absent, broken or unreadable it is. */
type BoundedRead = { readonly bytes: Buffer } | { readonly reading: "absent" | "broken" | "unreadable" };

/**
 * The file at `path`, read whole. No file is absent, and a link refused by O_NOFOLLOW (ELOOP) is broken. Any other failed open asks
 * what the path itself is: something other than a regular file (a socket, which cannot be opened, among them) is broken, and a
 * regular file, or a path that cannot be read either, is unreadable. Once open, it is read to its end: something other than a
 * regular file, or more than 4096 bytes, is broken, and a failed stat or read is unreadable.
 */
function readBounded(path: string, io: PointerIo): BoundedRead {
  let fd: number;
  try {
    fd = io.open(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { reading: "absent" };
    if (code === "ELOOP") return { reading: "broken" };
    try { return { reading: io.isOther(path) ? "broken" : "unreadable" }; } catch { return { reading: "unreadable" }; }
  }
  try {
    if (!io.isFile(fd)) return { reading: "broken" };
    // A read may return fewer bytes than asked for, so the file is read until it ends, or until it is past 4096 bytes.
    const parts: Buffer[] = [];
    let length = 0;
    for (;;) {
      const part = Buffer.alloc(MAX_BYTES + 1 - length);
      const got = io.read(fd, part);
      if (got === 0) break;
      parts.push(part.subarray(0, got));
      length += got;
      if (length > MAX_BYTES) return { reading: "broken" };
    }
    return { bytes: Buffer.concat(parts) };
  } catch {
    return { reading: "unreadable" };
  } finally {
    try { io.close(fd); } catch { /* closing a descriptor opened read-only changes nothing */ }
  }
}

/** The pointer at `path`: the bounded read, and broken when its bytes are not the one form the worker writes. */
export function readPointer(path: string, io: PointerIo = NODE_IO): PointerReading {
  const read = readBounded(path, io);
  if (!("bytes" in read)) return read;
  const run = POINTER.exec(read.bytes.toString("utf8"))?.[1];
  return run === undefined ? { reading: "broken" } : { reading: "names", run };
}

/** A run file's text by the same bounded read, or undefined unless the read gave the whole file. */
export function readText(path: string, io: PointerIo = NODE_IO): string | undefined {
  const read = readBounded(path, io);
  return "bytes" in read ? read.bytes.toString("utf8") : undefined;
}
