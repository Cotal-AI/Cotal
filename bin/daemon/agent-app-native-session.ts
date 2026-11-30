import { randomUUID } from "node:crypto";
import type { Readable, Writable } from "node:stream";
import type { AgentAppRequester } from "./agent-app-operations.js";
import { agentAppSessionFrames } from "./agent-app-session-frames.js";

type NativeRequester = Extract<AgentAppRequester, { kind: "native" }>;
const frameLimit = 64 * 1024;

interface NativeAgentAppHost<Request, Result> {
  decode(value: unknown): Request | undefined;
  request(request: Request, caller: NativeRequester, disconnected: AbortSignal): Promise<Result>;
  disconnect(caller: NativeRequester): void;
}

function envelope(value: unknown): { id: string; request: unknown } | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (raw.v !== 1 || typeof raw.id !== "string" || !raw.id.length || raw.id.length > 64 || /[^A-Za-z0-9_-]/.test(raw.id) || !Object.hasOwn(raw, "request") ||
      Object.keys(raw).some(key => key !== "v" && key !== "id" && key !== "request")) return undefined;
  return { id: raw.id, request: raw.request };
}

function send(output: Writable, frame: object): Promise<void> {
  const encoded = `${JSON.stringify(frame)}\n`;
  if (Buffer.byteLength(encoded) > frameLimit) throw new Error("The agent app reply is too large.");
  return new Promise((resolve, reject) => output.write(encoded, error => error ? reject(error) : resolve()));
}

/** The native pipe is the authority. Neither a caller nor a session ID can be selected in JSON. */
export async function runNativeAgentAppSession<Request, Result>(
  input: Readable, output: Writable, host: NativeAgentAppHost<Request, Result>,
): Promise<void> {
  const caller = { kind: "native", session: randomUUID() } as const;
  const lifetime = new AbortController();
  const disconnect = () => {
    if (lifetime.signal.aborted) return;
    lifetime.abort();
    host.disconnect(caller);
  };
  const lostOutput = () => { disconnect(); input.destroy(); };
  input.once("end", disconnect);
  input.once("error", disconnect);
  output.once("close", lostOutput);
  output.once("error", lostOutput);
  try {
    for await (const value of agentAppSessionFrames(input, frameLimit - 1)) {
      if (lifetime.signal.aborted) return;
      const frame = envelope(value);
      const request = frame && host.decode(frame.request);
      if (!frame || request === undefined) {
        await send(output, { v: 1, id: frame?.id ?? null, ok: false, error: "bad-request" });
        continue;
      }
      try {
        const result = await host.request(request, caller, lifetime.signal);
        if (!lifetime.signal.aborted) await send(output, { v: 1, id: frame.id, ok: true, result });
      } catch {
        if (!lifetime.signal.aborted) await send(output, { v: 1, id: frame.id, ok: false, error: "unconfirmed" });
      }
    }
  } catch {
    // Malformed input closes the pipe. Never print request data, maker diagnostics, or exceptions.
  } finally {
    disconnect();
    input.off("end", disconnect);
    input.off("error", disconnect);
    output.off("close", lostOutput);
    output.off("error", lostOutput);
  }
}
