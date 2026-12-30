import { StringDecoder } from "node:string_decoder";
import type { Duplex } from "node:stream";
import { terminalFrameBytes, type AttachSession } from "@cotal-ai/core";
import { eachTerminalFrame, sendTerminalBytes, sendTerminalFrame } from "@cotal-ai/workspace/attach";
import type { AttachEndReason } from "./bridge.js";

/** How much unsent output a viewer may be behind by. Beyond it the output is left out, and the viewer gets the whole screen once it has caught up. */
const BEHIND_BYTES = 1024 * 1024;
const END_GRACE_MS = 1_500;

export interface DirectTerminal {
  /** End the session with its reason. Idempotent. */
  end(reason: AttachEndReason): void;
  /** Settles when the connection is gone. */
  readonly closed: Promise<void>;
}

/** Serves one terminal to a viewer on this computer. It speaks the frames of a mesh session: the viewer says `ready`, gets the current
 *  screen, and then every byte after it. */
export function serveDirectTerminal({ socket, session, exitReason }: { socket: Duplex; session: AttachSession; exitReason: () => AttachEndReason }): DirectTerminal {
  let state: "waiting" | "repainting" | "live" | "behind" = "waiting";
  let ended = false, exited = false;
  /** What the terminal said while its screen was read. Undefined once that is more than a viewer may be behind by. */
  let since: Buffer[] | undefined;
  let sinceBytes = 0;
  const repaint = async (): Promise<void> => {
    state = "repainting";
    let screen: Buffer;
    do {
      since = [];
      sinceBytes = 0;
      try { screen = await session.backlog(); } catch { end("closed"); return; }
      if (ended) return;
    } while (since === undefined);
    sendTerminalBytes(socket, screen);
    for (const bytes of since as Buffer[]) sendTerminalBytes(socket, bytes);
    since = undefined;
    state = "live";
    if (exited) end(exitReason());
  };
  const offData = session.onData((bytes) => {
    if (state === "repainting") {
      sinceBytes += bytes.length;
      if (sinceBytes > BEHIND_BYTES) since = undefined; else since?.push(bytes);
    } else if (state === "live") {
      sendTerminalBytes(socket, bytes);
      if (socket.writableLength > BEHIND_BYTES) state = "behind";
    }
  });
  // A viewer that is still being painted gets the last screen first.
  const offExit = session.onExit(() => { exited = true; if (state === "live") end(exitReason()); });
  const stop = (): boolean => {
    if (ended) return false;
    ended = true;
    offData();
    offExit();
    return true;
  };
  function end(reason: AttachEndReason): void {
    if (!stop()) return;
    sendTerminalFrame(socket, { k: "end", reason });
    socket.end();
    setTimeout(() => socket.destroy(), END_GRACE_MS).unref();
  }
  const closed = new Promise<void>((resolve) => { socket.once("close", () => { stop(); resolve(); }); });
  socket.on("drain", () => { if (state === "behind" && !ended) void repaint(); });
  const typed = new StringDecoder("utf8");
  void eachTerminalFrame(socket, (frame) => {
    if (ended) return;
    if (frame.k === "ready" && state === "waiting") void repaint();
    // The program can be gone, and its terminal with it.
    else if (frame.k === "data") try { session.write(typed.write(Buffer.from(terminalFrameBytes(frame)))); } catch { /* onExit ends the session */ }
    else if (frame.k === "resize") try { session.resize(frame.cols, frame.rows); } catch { /* onExit ends the session */ }
  }).catch(() => undefined).finally(() => { if (stop()) socket.destroy(); });
  return { end, closed };
}
