import { closeSync, fstatSync, renameSync, writeSync } from "node:fs";
import { openPrivateAppend } from "@cotal-ai/core";

const LIMIT_BYTES = 1024 * 1024;

/** A private log that one connector process appends to for its whole life. It takes at most two files
 *  of `limit` bytes: at the limit the log moves to `<path>.1`, over the one before it, and a new one
 *  starts at `path`. It takes over `fd`, an open descriptor for `path`. */
export class BoundedLog {
  constructor(readonly path: string, private fd: number, private readonly limit = LIMIT_BYTES) {}

  append(text: string): void {
    const { size } = fstatSync(this.fd);
    if (size > 0 && size + Buffer.byteLength(text) > this.limit) this.startNew();
    writeSync(this.fd, text);
  }

  private startNew(): void {
    let next: number;
    try {
      renameSync(this.path, `${this.path}.1`);
      next = openPrivateAppend(this.path);
    } catch {
      // The private home can be removed while its process still ends. The open file takes the line,
      // and a log that cannot move must not stop the agent it reports on.
      return;
    }
    closeSync(this.fd);
    this.fd = next;
  }
}
