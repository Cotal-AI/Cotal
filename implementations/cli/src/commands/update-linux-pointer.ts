/**
 * The system updater's last-installed pointer as `cotal update` reads it, split the way the desktop window's reader splits it
 * (`desktop/src-tauri/src/linux_update_record.rs`): a pointer naming one run, absent, broken (present but not one exact pointer: not
 * a regular file, a symbolic link, more than 4096 bytes, or bytes that are not the one form the worker writes), or unreadable (any
 * other failure to open or read it). Only a broken pointer is the worker's own reason to pause; an unreadable one says nothing
 * either way.
 */
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";

const MAX_BYTES = 4096;
const POINTER = /^\{"kind":"cotal-linux-package-update-pointer","schema":1,"run":"([0-9a-f]{32})"\}\n?$/;

export type PointerReading =
  | { readonly reading: "names"; readonly run: string }
  | { readonly reading: "absent" | "broken" | "unreadable" };

/** The file operations the read makes, so a cell can give a read that fails without changing a file's mode. */
export interface PointerIo {
  open(path: string): number;
  isFile(fd: number): boolean;
  read(fd: number, buffer: Buffer): number;
  close(fd: number): void;
}

/** Opened non-blocking, so a FIFO is never waited on, and without following a link; the type is read from the open descriptor. */
const NODE_IO: PointerIo = {
  open: path => openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW),
  isFile: fd => fstatSync(fd).isFile(),
  read: (fd, buffer) => readSync(fd, buffer, 0, buffer.length, 0),
  close: fd => closeSync(fd),
};

/** The pointer at `path`. A link refused by O_NOFOLLOW (ELOOP) is broken; any other failure to open, stat or read is unreadable. */
export function readPointer(path: string, io: PointerIo = NODE_IO): PointerReading {
  let fd: number;
  try {
    fd = io.open(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { reading: code === "ENOENT" ? "absent" : code === "ELOOP" ? "broken" : "unreadable" };
  }
  try {
    if (!io.isFile(fd)) return { reading: "broken" };
    const buffer = Buffer.alloc(MAX_BYTES + 1);
    const length = io.read(fd, buffer);
    if (length > MAX_BYTES) return { reading: "broken" };
    const run = POINTER.exec(buffer.subarray(0, length).toString("utf8"))?.[1];
    return run === undefined ? { reading: "broken" } : { reading: "names", run };
  } catch {
    return { reading: "unreadable" };
  } finally {
    try { io.close(fd); } catch { /* closing a descriptor opened read-only changes nothing */ }
  }
}
