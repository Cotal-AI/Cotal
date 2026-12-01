/** Bounded native-service output, retained when Task Scheduler has no terminal to show it in. */
import { closeSync, fstatSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { join } from "node:path";
import { createPrivateRecord, hardenPrivate, openPrivateAppend, writeSecretFile, writeSecretFileAtomic } from "@cotal-ai/core";
import { readLocalRecordSource } from "@cotal-ai/workspace";

export const nativeDaemonLog = (state: string): string => join(state, "daemon.log");
export const previousNativeDaemonLog = (state: string): string => join(state, "daemon.previous.log");
/** Output past which the log is replaced, and the most output kept in memory. */
const outputLimit = 64 * 1024;
/** Output a replacement keeps, and the output between two replacement attempts. */
const replacedOutput = 32 * 1024;
/** The largest daemon.log a launch writes, its launch line included. */
export const nativeDaemonLogBytes = outputLimit + replacedOutput + 128;
const hardeningDeadlineMs = 5_000;
let capturing = false;

function archivePreviousLog(state: string, file: string): boolean {
  try {
    const previous = readLocalRecordSource(file, nativeDaemonLogBytes, true);
    if (previous?.length) writeSecretFileAtomic(previousNativeDaemonLog(state), previous);
    return true;
  } catch {
    return false;
  }
}

/** The newest `limit` bytes of `output`, copied so nothing larger stays allocated. A leading fragment
 *  of a line is dropped only when what follows it is at least half the limit. */
function newest(output: Buffer, limit: number): Buffer {
  if (output.length <= limit) return output;
  let start = output.length - limit;
  const newline = output[start - 1] === 10 ? -1 : output.indexOf(10, start);
  if (newline >= 0 && output.length - newline - 1 >= limit / 2) start = newline + 1;
  return Buffer.from(output.subarray(start));
}

/** Replace `file` by `bytes` through a private temporary file that gets the launch log's ACL. A
 *  hardening call that passes its deadline fails the replacement. */
function replaceLog(file: string, bytes: Buffer, close: () => void): void {
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    rmSync(temporary, { force: true });
    createPrivateRecord(temporary, bytes);
    hardenPrivate(temporary, "file", hardeningDeadlineMs);
    close();
    renameSync(temporary, file);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

/** Appends output to the launch log in order, only to the file daemon.log still names. When the log
 *  would pass the limit, or its file is gone, it is replaced by the newest `replacedOutput`, so
 *  replacements come at most once per `replacedOutput` of output. A failed write is never thrown to the
 *  logging caller: unwritten output waits in memory. A failed replacement leaves the saved log as it
 *  was, appending continues up to `nativeDaemonLogBytes`, and the next attempt waits for another
 *  `replacedOutput` of output. */
function launchLog(file: string, header: Buffer) {
  let fd: number | undefined = openPrivateAppend(file);
  let kept: Buffer = Buffer.alloc(0);
  let pending: Buffer = Buffer.alloc(0);
  let gap = false;
  let size = 0;
  let failed = false;
  let sinceAttempt = 0;
  const reopen = () => { try { fd = openPrivateAppend(file); } catch { fd = undefined; } };
  const named = (open: number): boolean => {
    const held = fstatSync(open, { bigint: true });
    const current = statSync(file, { bigint: true, throwIfNoEntry: false });
    return current !== undefined && current.ino === held.ino && current.dev === held.dev;
  };
  const replace = (): boolean => {
    sinceAttempt = 0;
    const output = newest(kept, replacedOutput);
    try {
      replaceLog(file, Buffer.concat([header, output]), () => { if (fd !== undefined) closeSync(fd); fd = undefined; });
    } catch {
      failed = true;
      if (fd === undefined) reopen();
      return false;
    }
    failed = false;
    reopen();
    size = output.length;
    pending = Buffer.alloc(0);
    gap = false;
    return true;
  };
  const flush = (): void => {
    if (gap || pending.length === 0 || size + pending.length > outputLimit + replacedOutput) return;
    const written = writeSync(fd!, pending);
    size += written;
    pending = Buffer.from(pending.subarray(written));
  };
  return {
    write(bytes: Buffer): void {
      kept = newest(Buffer.concat([kept, bytes]), outputLimit);
      sinceAttempt += bytes.length;
      if (!gap) pending = Buffer.concat([pending, bytes]);
      try {
        if (!gap && (pending.length > outputLimit || fd === undefined || !named(fd))) { gap = true; pending = Buffer.alloc(0); }
        const due = !failed || sinceAttempt >= replacedOutput;
        if ((gap || size + pending.length > outputLimit) && due && replace()) return;
        flush();
      } catch { /* The output stays in memory until a later write can save it. */ }
    },
    close(): void {
      try { if (fd !== undefined) closeSync(fd); } catch { /* The process is exiting. */ }
    },
  };
}

/** Start a fresh private log for this launch. Keep stdout/stderr behavior for manual diagnosis. */
export function captureNativeDaemonOutput(state: string): void {
  if (capturing) return;
  const file = nativeDaemonLog(state);
  const archived = archivePreviousLog(state, file);
  const header = Buffer.from(`daemon service launch ${new Date().toISOString()}\n`);
  writeSecretFile(file, header);
  const log = launchLog(file, header);
  capturing = true;
  for (const stream of [process.stdout, process.stderr]) {
    const original = stream.write.bind(stream);
    stream.write = ((chunk: string | Uint8Array, ...args: unknown[]) => {
      const text = (typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"))
        .replace(/eyJ[A-Za-z0-9_.-]*/g, "<redacted>");
      log.write(Buffer.from(text));
      return Reflect.apply(original, stream, [chunk, ...args]);
    }) as typeof stream.write;
  }
  process.once("exit", () => log.close());
  if (!archived) process.stderr.write("daemon: could not save the previous service log\n");
}

/** launchd opens StandardOutPath with its own umask, so the log it creates is readable by others. */
export function privateLaunchdLog(state: string): void {
  closeSync(openPrivateAppend(nativeDaemonLog(state)));
}
