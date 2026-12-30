import { spawn } from "node:child_process";
import { closeSync, write } from "node:fs";
import { createRequire } from "node:module";
import { constants } from "node:os";
import { ReadStream } from "node:tty";
import type { IPty } from "@lydell/node-pty";
import { DEFAULT_COLS, DEFAULT_ROWS } from "@cotal-ai/seat";
import type { PreparedPtyWork } from "./work-scope.js";

type Native = {
  open(cols: number, rows: number): { master: number; slave: number; pty: string };
  resize(fd: number, cols: number, rows: number, width: number, height: number): void;
};

/** How long a full terminal gets to take more input before the next attempt. */
const RETRY_MS = 5;

/** Write to a terminal in order and in full. Its descriptor doesn't block, so one write can take a part of the text or none. */
export function terminalWriter(fd: number, open: () => boolean): (text: string | Buffer) => void {
  const waiting: Buffer[] = [];
  const next = (): void => {
    const chunk = waiting[0];
    if (!chunk || !open()) { waiting.length = 0; return; }
    write(fd, chunk, (error, written) => {
      if (error && error.code !== "EAGAIN") { waiting.length = 0; return; }
      if (error || written < chunk.length) waiting[0] = chunk.subarray(error ? 0 : written);
      else waiting.shift();
      if (error || written === 0) setTimeout(next, RETRY_MS);
      else next();
    });
  };
  return (text) => {
    const chunk = typeof text === "string" ? Buffer.from(text) : text;
    if (chunk.length === 0 || !open()) return;
    waiting.push(chunk);
    if (waiting.length === 1) next();
  };
}

export function startDarwinTerminal(prepare: (slave: string) => PreparedPtyWork, beforeStop: () => void) {
  const { native } = createRequire(import.meta.url)("@lydell/node-pty") as { native: Native };
  const pair = native.open(DEFAULT_COLS, DEFAULT_ROWS);
  let master: ReadStream | undefined;
  try {
    master = new ReadStream(pair.master);
    master.setEncoding("utf8");
    master.on("error", () => {});
    const work = prepare(pair.pty);
    const child = spawn(work.command, work.args, { cwd: work.cwd, env: work.env, stdio: "ignore", windowsHide: true });
    child.on("error", () => {});
    try { work.record(child.pid); }
    catch (error) { beforeStop(); child.kill("SIGKILL"); throw error; }
    // Keep the slave open until the relay finishes passing the terminal's final output.
    child.once("close", () => closeSync(pair.slave));
    const stream = master;
    const proc: Pick<IPty, "pid" | "write" | "resize" | "kill" | "onData" | "onExit"> = {
      pid: child.pid!,
      write: terminalWriter(pair.master, () => !stream.destroyed),
      resize: (cols, rows) => { if (!stream.destroyed) native.resize(pair.master, cols, rows, 0, 0); },
      kill: (signal) => { child.kill(signal as NodeJS.Signals | undefined); },
      onData: (fn) => {
        const data = (chunk: string | Buffer) => fn(String(chunk));
        stream.on("data", data);
        return { dispose: () => { stream.off("data", data); } };
      },
      onExit: (fn) => {
        const exited = (code: number | null, signal: NodeJS.Signals | null) => {
          const end = () => fn({ exitCode: code ?? 0, signal: signal ? constants.signals[signal] : undefined });
          if (stream.closed) end();
          else {
            // A detached descendant can keep the slave open after the command exits.
            const drain = setTimeout(() => stream.destroy(), 100);
            stream.once("close", () => { clearTimeout(drain); end(); });
          }
        };
        child.once("close", exited);
        return { dispose: () => { child.off("close", exited); } };
      },
    };
    return { proc, work };
  } catch (error) {
    if (master) master.destroy();
    else closeSync(pair.master);
    closeSync(pair.slave);
    throw error;
  }
}
