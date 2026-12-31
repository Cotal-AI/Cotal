/** The private copy of a saved session on its way to another computer (SPEC 13.22). It has no name on the disk from the
 *  moment it exists, so a Manager that ends, however it ends, leaves nothing of it behind. */
import { randomBytes } from "node:crypto";
import { closeSync, constants, openSync, readSync, statfsSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { LocalForkSnapshotFile } from "@cotal-ai/core";
import { stageRoot } from "./control-fork-source.js";

export interface SessionCopy {
  readonly fd: number;
  write(piece: Uint8Array): void;
  read(offset: number, length: number): Uint8Array;
  /** Hand the open file on. Closing it belongs to the taker from here. */
  release(size: number): LocalForkSnapshotFile;
  close(): void;
}

export function openSessionCopy(): SessionCopy {
  const path = join(stageRoot(), `transfer-${randomBytes(16).toString("hex")}`);
  const fd = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { unlinkSync(path); } catch (e) { closeSync(fd); throw e; }
  let open = true;
  // A closed number can already be another file's.
  const held = (): number => { if (!open) throw new Error("the copy of this session is closed"); return fd; };
  return {
    fd,
    write(piece) { for (let at = 0; at < piece.byteLength;) at += writeSync(held(), piece, at, piece.byteLength - at); },
    read(offset, length) {
      const bytes = Buffer.allocUnsafe(length);
      let at = 0;
      while (at < length) {
        const count = readSync(held(), bytes, at, length - at, offset + at);
        if (count === 0) break;
        at += count;
      }
      return bytes.subarray(0, at);
    },
    release(size) {
      held();
      open = false;
      let taken = true;
      return { fd, size, close() { if (taken) { taken = false; closeSync(fd); } } };
    },
    close() { if (open) { open = false; closeSync(fd); } },
  };
}

/** Whether `size` bytes fit `copies` times on the disk that holds these copies. */
export function roomForSession(size: number, copies: number): boolean {
  const disk = statfsSync(stageRoot(), { bigint: true });
  return disk.bavail * disk.bsize >= BigInt(size) * BigInt(copies);
}
