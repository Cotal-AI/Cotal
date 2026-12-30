import { StringDecoder } from "node:string_decoder";
import type { Duplex } from "node:stream";
import { decodeTerminalFrame, encodeTerminalData, registry, terminalFrameBytes, type Extension, type TerminalFrame } from "@cotal-ai/core";
import type { TerminalTransport } from "./attach-client.js";

/** Terminal bytes in one frame. */
const PART_BYTES = 64 * 1024;
/** A line holds one frame of at most {@link PART_BYTES} as base64. */
const LINE_CHARS = 256 * 1024;
const CLOSE_GRACE_MS = 1_000;

/** One agent on this computer. `lifecycle` names the run that the caller chose, where it chose one. */
export interface DirectTerminalRequest {
  readonly space: string;
  readonly instance: string;
  readonly agent: string;
  readonly lifecycle?: string;
}

/** The run of an agent that a terminal belongs to. The name can go to another run later. */
export interface TerminalRun {
  readonly id: string;
  readonly lifecycleUid: string;
}

/** Opens the terminal of an agent that this computer's own Manager runs. The answer is a connection that carries the session and the run it
 *  belongs to, the reason why the Manager opens none, or nothing where neither the Manager nor the agent is here. */
export interface DirectTerminalHost extends Extension {
  readonly kind: "direct-terminal";
  open(request: DirectTerminalRequest): Promise<{ readonly socket: Duplex; readonly run: TerminalRun } | { readonly refusal: string } | undefined>;
}

/** The frames of a mesh terminal session, one JSON line each. */
export function sendTerminalFrame(socket: Duplex, frame: TerminalFrame): void {
  if (socket.writable) socket.write(`${JSON.stringify(frame)}\n`);
}

export function sendTerminalBytes(socket: Duplex, bytes: Buffer): void {
  for (let at = 0; at < bytes.length; at += PART_BYTES) sendTerminalFrame(socket, encodeTerminalData(bytes.subarray(at, at + PART_BYTES)));
}

/** Hands on each frame in its order and reads no further until it is taken. Ends with the connection, and throws on anything that isn't a frame. */
export async function eachTerminalFrame(socket: Duplex, take: (frame: TerminalFrame) => void | Promise<void>): Promise<void> {
  const decoder = new StringDecoder("utf8");
  let rest = "";
  for await (const chunk of socket) {
    rest += decoder.write(chunk as Buffer);
    for (let end = rest.indexOf("\n"); end >= 0; end = rest.indexOf("\n")) {
      const line = rest.slice(0, end);
      rest = rest.slice(end + 1);
      await take(decodeTerminalFrame(JSON.parse(line)));
    }
    if (rest.length > LINE_CHARS) throw new Error("a terminal frame is too long");
  }
}

/** The caller's side of a direct session, for {@link attachClient}. */
function directSessionTransport(socket: Duplex): TerminalTransport {
  let onReadyCb: (() => void) | undefined;
  let onDataCb: ((bytes: Buffer) => void | Promise<void>) | undefined;
  let onEndCb: ((err?: Error, reason?: string) => void) | undefined;
  let ended = false;
  const fireEnd = (err?: Error, reason?: string): void => {
    if (ended) return;
    ended = true;
    onEndCb?.(err, reason);
  };
  const run = async (): Promise<void> => {
    if (ended) return;
    sendTerminalFrame(socket, { k: "ready" });
    onReadyCb?.();
    try {
      await eachTerminalFrame(socket, async (frame) => {
        if (frame.k === "data") await onDataCb?.(Buffer.from(terminalFrameBytes(frame)));
        else if (frame.k === "end") fireEnd(undefined, frame.reason);
      });
      fireEnd(undefined, "peer-closed");
    } catch (e) { fireEnd(e as Error, "connection-closed"); }
  };
  socket.on("error", () => { /* The reader above ends the session with it. */ });
  // The caller sets its callbacks on the transport first.
  setImmediate(() => void run());
  return {
    onReady: (cb) => { onReadyCb = cb; },
    onData: (cb) => { onDataCb = cb; },
    onEnd: (cb) => { onEndCb = cb; },
    send: (bytes) => sendTerminalBytes(socket, bytes),
    resize: (cols, rows) => { if (cols > 0 && rows > 0) sendTerminalFrame(socket, { k: "resize", cols, rows }); },
    close: () => {
      if (!socket.destroyed) {
        socket.end();
        setTimeout(() => socket.destroy(), CLOSE_GRACE_MS).unref();
      }
      fireEnd(undefined, "detached");
    },
  };
}

/** A terminal opened on this computer, and the run it belongs to. */
export interface OpenedTerminal {
  readonly transport: TerminalTransport;
  readonly run: TerminalRun;
}

/** The terminal of an agent on this computer, opened without the mesh, or nothing where the mesh has to be asked: the agent isn't here, it
 *  belongs to somebody else, or its Manager is of an older version. A command inside an agent keeps to the mesh. That is a convention, not
 *  a protection: whatever runs as this account can open the connection itself. */
export async function openDirectTerminal(request: DirectTerminalRequest): Promise<OpenedTerminal | { readonly refusal: string } | undefined> {
  if (process.env.COTAL_LIFECYCLE_UID || process.env.COTAL_MANAGER_INSTANCE || !registry.provides("direct-terminal", "hosted-manager")) return undefined;
  try {
    const opened = await (await registry.load<DirectTerminalHost>("direct-terminal", "hosted-manager")).open(request);
    return opened === undefined || "refusal" in opened ? opened : { transport: directSessionTransport(opened.socket), run: opened.run };
  } catch { return undefined; /* Whatever stands in the way here, the mesh can still be asked. */ }
}
