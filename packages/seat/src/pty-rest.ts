/** Reads what an exited child's pty still holds when its stream ends early. */
import { readSync } from "node:fs";
import type { ReadStream } from "node:tty";
import type { IPty } from "@lydell/node-pty";

/**
 * Hand `push` the output a child left in its pty when it exited before it was read. libuv before
 * 1.52, which every Node 22 has, ends the stream of a pty whose child has exited after the first
 * read, and one read returns 4095 bytes at most (libuv #4992). The descriptor is still open at
 * `end`, and node-pty reports the exit only once it is closed, so the rest arrives before the exit.
 * A later libuv has read everything by then, and the first read here fails.
 */
export function readPtyRest(proc: IPty, push: (data: string) => void): void {
  // node-pty names neither in its types. Its version is pinned, and without them this throws at launch.
  const { _socket, fd } = proc as unknown as { _socket: ReadStream; fd: number };
  _socket.once("end", () => {
    const rest: Buffer[] = [];
    const chunk = Buffer.alloc(4096);
    try {
      for (let n = readSync(fd, chunk); n > 0; n = readSync(fd, chunk)) rest.push(Buffer.from(chunk.subarray(0, n)));
    } catch {
      /* EIO: nothing is left, and no process holds the other side */
    }
    if (rest.length) push(Buffer.concat(rest).toString("utf8"));
  });
}
