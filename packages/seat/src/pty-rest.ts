/** Reads what an exited child's pty still holds when its stream ends early. */
import { readSync } from "node:fs";
import type { ReadStream } from "node:tty";
import type { IPty } from "@lydell/node-pty";

/**
 * Keep the output a child left in its pty when it exited before it was read. libuv before 1.52,
 * which every Node 22 has, ends the stream of a pty whose child has exited after the first read,
 * and one read returns 4095 bytes at most (libuv #4992). The rest is put into the stream before
 * that end, so the stream's own decoder joins a character the two reads split, and `onData` gets it
 * before node-pty reports the exit. A later libuv has read everything by then, and the first read
 * here fails.
 */
export function keepPtyRest(proc: IPty): void {
  // node-pty names neither in its types. Its version is pinned, and without them this throws at launch.
  const { _socket, fd } = proc as unknown as { _socket: ReadStream; fd: number };
  const push = _socket.push.bind(_socket);
  _socket.push = (chunk: unknown, encoding?: BufferEncoding): boolean => {
    if (chunk === null) {
      const rest = Buffer.alloc(4096);
      try {
        for (let n = readSync(fd, rest); n > 0; n = readSync(fd, rest)) push(Buffer.from(rest.subarray(0, n)));
      } catch {
        /* EIO: nothing is left, and no process holds the other side */
      }
    }
    return push(chunk, encoding);
  };
}
