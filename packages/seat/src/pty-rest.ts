/** Reads what an exited child's pty still holds when its stream ends early. */
import { readSync } from "node:fs";
import type { ReadStream } from "node:tty";
import type { IPty } from "@lydell/node-pty";

/**
 * Keep the output a child left in its pty when it exited before it was read. libuv before 1.52,
 * which every Node 22 has, ends the stream of a pty whose child has exited after the first read,
 * and one read returns 4095 bytes at most (libuv issue 4992). The rest is put into the stream before
 * that end, so the stream's own decoder joins a character the two reads split, and `onData` gets it
 * before node-pty reports the exit. A later libuv has read everything by then, and the first read
 * here finds nothing. EIO is how Linux says that nothing is left and no process holds the other
 * side. Any other failure leaves the output incomplete and goes to `note`.
 */
export function keepPtyRest(proc: IPty, note: (line: string) => void): void {
  // node-pty names neither in its types. Its version is pinned.
  const { _socket, fd } = proc as unknown as { _socket?: ReadStream; fd?: number };
  if (typeof _socket?.push !== "function" || typeof fd !== "number") throw new Error("this node-pty does not expose the terminal's stream and descriptor");
  const next = (): Buffer | undefined => {
    const bytes = Buffer.alloc(4096);
    try {
      return bytes.subarray(0, readSync(fd, bytes));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EIO") note(`the end of the terminal output could not be read: ${code}\n`);
      return undefined;
    }
  };
  const push = _socket.push.bind(_socket);
  _socket.push = (chunk: unknown, encoding?: BufferEncoding): boolean => {
    if (chunk === null) for (let rest = next(); rest?.length; rest = next()) push(rest);
    return push(chunk, encoding);
  };
}
