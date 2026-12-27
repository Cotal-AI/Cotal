import { spawn } from "node:child_process";
import { closeSync, writeSync } from "node:fs";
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

export function startDarwinTerminal(prepare: (slave: string) => PreparedPtyWork) {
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
    catch (error) { child.kill("SIGKILL"); throw error; }
    // Keep the slave open until the relay finishes passing the terminal's final output.
    child.once("close", () => closeSync(pair.slave));
    const stream = master;
    const proc: Pick<IPty, "pid" | "write" | "resize" | "kill" | "onData" | "onExit"> = {
      pid: child.pid!,
      write: (text) => {
        if (stream.destroyed) return;
        writeSync(pair.master, typeof text === "string" ? Buffer.from(text) : text);
      },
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
