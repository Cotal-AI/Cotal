import { serialize } from "node:v8";

const MAX_BYTES = 8 * 1024 * 1024;
const MAX_TERMINAL_QUEUE_BYTES = 2 * 1024 * 1024;
const MAX_CALLS = 256;
const CALL_TIMEOUT_MS = 90_000;
const PROBE_TIMEOUT_MS = 15_000;
const HANDLE_CALLS = new Set(["spawn", "spawn-delegated", "adopt", "reserve"]);

type Frame = { v: 1; kind: "call"; id: number; method: string; args: unknown[] }
  | { v: 1; kind: "reply"; id: number; result: unknown }
  | { v: 1; kind: "error"; id: number; code: string; message: string }
  | { v: 1; kind: "event"; event: unknown };

export class ExecutorError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

/** Private parent/child IPC. A dropped reply is never retried, since the call may have run. */
export function executorChannel(send: (frame: Frame, done: (error: Error | null) => void) => void, onFault: (error: Error) => void) {
  const pending = new Map<number, (error?: Error, value?: unknown) => void>();
  let incoming = 0, id = 0;
  let queued = 0;
  let closed: Error | undefined;
  const close = (error: Error) => {
    closed ??= error;
    for (const complete of pending.values()) complete(closed);
  };
  const fault = (error: Error) => {
    if (closed) return;
    close(error);
    onFault(error);
  };
  const write = (frame: Frame, terminal = false): boolean => {
    try {
      const bytes = serialize(frame).length;
      if (terminal && queued + bytes > MAX_TERMINAL_QUEUE_BYTES) return false;
      if (bytes > MAX_BYTES || queued + bytes > 4 * MAX_BYTES) throw new Error("Manager executor output exceeds its byte limit");
      queued += bytes;
      send(frame, error => { queued -= bytes; if (error) fault(error); });
      return true;
    } catch (error) { fault(error instanceof Error ? error : new Error(String(error))); return false; }
  };
  return {
    call(method: string, ...args: unknown[]): Promise<unknown> {
      if (closed) return Promise.reject(closed);
      if (pending.size >= MAX_CALLS) return Promise.reject(new Error("Manager executor has too many active calls"));
      const request = ++id;
      return new Promise((resolve, reject) => {
        // A live executor may still return an owned handle after the request deadline. Only
        // channel loss can end the wait without a result; timing out here would orphan it.
        const timer = HANDLE_CALLS.has(method) ? undefined : setTimeout(() => {
          const error = new Error(`Manager executor ${method} did not confirm the result`);
          if (method === "probe") fault(error);
          else complete(error);
        }, method === "probe" ? PROBE_TIMEOUT_MS : CALL_TIMEOUT_MS);
        const complete = (error?: Error, result?: unknown) => {
          clearTimeout(timer);
          pending.delete(request);
          if (error) reject(error);
          else resolve(result);
        };
        pending.set(request, complete);
        write({ v: 1, kind: "call", id: request, method, args });
      });
    },
    event(event: unknown) { if (!closed) write({ v: 1, kind: "event", event }); },
    terminalEvent(event: unknown) { return !closed && write({ v: 1, kind: "event", event }, true); },
    receive(raw: unknown, invoke: (method: string, args: unknown[]) => unknown, event: (value: unknown) => void) {
      if (closed) return;
      const frame = raw as Partial<Frame> | null;
      if (frame?.v !== 1 || serialize(frame).length > MAX_BYTES) return fault(new Error("Invalid Manager executor frame"));
      if (frame.kind === "event") {
        try { event(frame.event); }
        catch (error) { fault(error instanceof Error ? error : new Error(String(error))); }
        return;
      }
      if (!("id" in frame && typeof frame.id === "number" && Number.isSafeInteger(frame.id) && frame.id > 0)) return fault(new Error("Invalid Manager executor call identity"));
      const request = frame.id;
      if (frame.kind === "reply") { pending.get(request)?.(undefined, frame.result); return; }
      if (frame.kind === "error" && typeof frame.code === "string" && typeof frame.message === "string") {
        pending.get(request)?.(new ExecutorError(frame.code, frame.message));
        return;
      }
      if (frame.kind !== "call" || typeof frame.method !== "string" || !Array.isArray(frame.args))
        return fault(new Error("Invalid Manager executor call"));
      const { method, args } = frame;
      if (method === "probe" && args.length === 0) { write({ v: 1, kind: "reply", id: request, result: true }); return; }
      if (incoming >= MAX_CALLS) return fault(new Error("Excess Manager executor calls"));
      incoming++;
      void Promise.resolve().then(() => invoke(method, args)).then(
        result => { if (!closed) write({ v: 1, kind: "reply", id: request, result }); },
        error => {
          if (closed) return;
          const code = error instanceof ExecutorError ? error.code : "error";
          const message = (error instanceof Error ? error.message : String(error)).slice(0, 4000);
          write({ v: 1, kind: "error", id: request, code, message });
        },
      ).finally(() => { incoming--; });
    },
    close,
  };
}
