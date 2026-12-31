import type { Socket } from "node:net";
import { DAEMON_WORKER_CALL_TIMEOUT_MS } from "./worker-protocol.js";

const MAX_FRAME = 1024 * 1024;
const MAX_BUFFERED_WRITES = 4 * MAX_FRAME;

/** The private transport has independent limits; a large worker reply cannot grow the public frame budget. */
export function workerChannel(socket: Socket, receive: (message: Record<string, unknown>) => void, closed: (error?: Error) => void) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let fragments: Buffer[] = [];
  let size = 0;
  let failure: Error | undefined;
  socket.on("error", error => { failure = error; });
  socket.once("close", () => closed(failure));
  socket.on("data", (data: Buffer) => {
    try {
      let start = 0;
      while (start < data.length) {
        const end = data.indexOf(0x0a, start);
        const fragment = data.subarray(start, end === -1 ? data.length : end);
        size += fragment.length;
        if (size >= MAX_FRAME) throw new Error("Daemon worker frame exceeds its byte limit");
        fragments.push(fragment);
        if (end === -1) return;
        const message: unknown = JSON.parse(decoder.decode(Buffer.concat(fragments, size)));
        fragments = [];
        size = 0;
        if (!message || typeof message !== "object" || Array.isArray(message)) throw new Error("Invalid daemon worker frame");
        receive(message as Record<string, unknown>);
        if (socket.destroyed) return;
        start = end + 1;
      }
    } catch (error) {
      socket.destroy(error instanceof Error ? error : new Error("Invalid daemon worker frame"));
    }
  });
  return {
    send(message: object): boolean {
      if (socket.destroyed || !socket.writable) return false;
      const frame = Buffer.from(`${JSON.stringify(message)}\n`);
      if (frame.length > MAX_FRAME || socket.writableLength + frame.length > MAX_BUFFERED_WRITES) {
        socket.destroy(new Error("Daemon worker output exceeds its byte limit"));
        return false;
      }
      socket.write(frame);
      return true;
    },
    close: () => { socket.destroy(); },
  };
}

export function workerCalls(send: (message: object) => boolean, version: number) {
  let next = 0;
  let closed = false;
  const pending = new Map<number, (error?: Error, value?: unknown) => void>();
  return {
    /** `untimed` keeps the entry until the worker answers or the channel closes, so a late answer is not dropped.
     *  `onSent` runs once, after the frame was written and before any answer can arrive. */
    call(method: string, args: readonly unknown[], options?: { untimed?: true; onSent?: () => void }): Promise<unknown> {
      if (closed || pending.size >= 256) return Promise.reject(new Error("Daemon worker control is unavailable"));
      const id = ++next;
      return new Promise((resolve, reject) => {
        const timer = options?.untimed ? undefined : setTimeout(() => finish(new Error(`Daemon worker ${method} timed out`)), DAEMON_WORKER_CALL_TIMEOUT_MS);
        const finish = (error?: Error, value?: unknown) => {
          clearTimeout(timer);
          pending.delete(id);
          if (error) reject(error);
          else resolve(value);
        };
        pending.set(id, finish);
        if (!send({ kind: "call", version, id, method, args })) finish(new Error("Daemon worker control closed"));
        else options?.onSent?.();
      });
    },
    receive(message: Record<string, unknown>, invoke: (method: string, args: unknown[]) => unknown) {
      const { id } = message;
      if (message.version !== version || typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) throw new Error("Invalid daemon worker call frame");
      if (message.kind === "return") {
        pending.get(id)?.(typeof message.error === "string" ? new Error(message.error) : undefined, message.result);
        return;
      }
      if (message.kind !== "call" || typeof message.method !== "string" || !Array.isArray(message.args)) throw new Error("Invalid daemon worker call");
      const { method, args } = message;
      void Promise.resolve().then(() => invoke(method, args)).then(
        result => { send({ kind: "return", version, id, result }); },
        error => { send({ kind: "return", version, id, error: (error instanceof Error ? error.message : String(error)).slice(0, 1000) }); },
      );
    },
    close(error = new Error("Daemon worker control closed")) {
      closed = true;
      for (const finish of pending.values()) finish(error);
    },
  };
}
