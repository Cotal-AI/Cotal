import { appendFileSync, chmodSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ChildProcess } from "node:child_process";
import { logTimePrefix } from "./native-log.js";
export const safeDiagnostic = (text: string) => text.replace(/\u001b\[[0-9;]*m/g, "").replace(/eyJ[A-Za-z0-9_.-]*/g, "<redacted>");
/** A console link carries the key that opens the console. */
export const redactConsoleLinks = (line: string) => line.replace(/(https?:\/\/[^\s]+\/#t=)\S+/g, "$1<redacted>");
const statusLine = (line: string) => redactConsoleLinks(safeDiagnostic(line)).replace(/[\x00-\x1f\x7f-\x9f]/g, " ").trim().slice(0, 300);

export function appendManagerLog(file: string, text: string): void {
  const size = statSync(file, { throwIfNoEntry: false })?.size ?? 0;
  if (size + Buffer.byteLength(text) > 1024 * 1024) renameSync(file, `${file}.1`);
  appendFileSync(file, text, { mode: 0o600 });
  if (process.platform !== "win32") chmodSync(file, 0o600);
}

// Each pipe has its own line boundary. Discard oversized lines in full so a split credential cannot be reconstructed.
export function managerLogLines(accept: (line: string) => void) {
  let pending = "", dropping = false;
  return (text: string, end = false) => {
    for (const part of text.split(/(?<=\n)/)) {
      if (!dropping) {
        if (pending.length + part.length > 16_384) { pending = ""; dropping = true; }
        else pending += part;
      }
      if (part.endsWith("\n")) {
        accept(dropping ? "<oversized Manager log line omitted>\n" : safeDiagnostic(pending));
        pending = ""; dropping = false;
      }
    }
    if (end && (pending || dropping)) {
      accept(dropping ? "<oversized Manager log line omitted>\n" : safeDiagnostic(pending));
      pending = ""; dropping = false;
    }
  };
}

export function managerStderrTail() {
  const lines: string[] = [];
  return {
    add(line: string) {
      const text = statusLine(line);
      if (!text) return;
      lines.push(text);
      if (lines.length > 3) lines.shift();
    },
    read: () => lines.join("\n"),
  };
}

export function managerExitReason(code: number | null, signal: NodeJS.Signals | null): string {
  if (code === 0) return "Manager exited cleanly";
  if (signal) return `Manager exited (${signal})`;
  return code === null ? "Manager disappeared (no exit status available)" : `Manager exited (code ${code})`;
}

export function observeChildExit(child: ChildProcess, record: (code: number | null, signal: NodeJS.Signals | null) => void): void {
  child.once("exit", (code, signal) => {
    // Inherited pipes can outlive the Manager. Let queued output drain without waiting for descendants.
    const finish = () => { clearTimeout(drain); child.off("close", finish); record(code, signal); };
    const drain = setTimeout(finish, 100);
    child.once("close", finish);
  });
}

/** The startup line a Manager wrote, without the time it puts in front of every line (stampConsole). */
export function managerStartupLine(line: string): string | undefined {
  const text = line.replace(logTimePrefix, "");
  return /^manager (?:startup|registration):/.test(text) ? statusLine(text) : undefined;
}

export function logManagerUnit(root: string, startup: (line: string) => void): () => string {
  const file = join(root, "manager.log");
  const stderr = managerStderrTail();
  const append = (line: string) => {
    const text = redactConsoleLinks(line);
    try {
      appendManagerLog(file, text);
    } catch { /* Diagnostics cannot stop the independent Manager. */ }
  };
  const stdoutLine = managerLogLines(append);
  const stderrLine = managerLogLines(line => {
    const stage = managerStartupLine(line);
    if (stage) startup(stage);
    stderr.add(line);
    append(line);
  });
  for (const [stream, receive] of [[process.stdout, stdoutLine], [process.stderr, stderrLine]] as const) {
    stream.write = ((chunk: string | Uint8Array, encoding?: BufferEncoding | (() => void), callback?: () => void) => {
      receive(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      queueMicrotask(() => (typeof encoding === "function" ? encoding : callback)?.());
      return true;
    }) as typeof stream.write;
  }
  return () => { stdoutLine("", true); stderrLine("", true); return stderr.read(); };
}
