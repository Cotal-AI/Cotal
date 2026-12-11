/** Bounded native-service output, retained when Task Scheduler has no terminal to show it in. */
import { closeSync, fstatSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { join } from "node:path";
import { createPrivateRecord, hardenPrivateAsync, openPrivateAppend, writePrivateRecord, writeSecretFile, writeSecretFileAtomic } from "@cotal-ai/core";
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
/** Test seam: wraps the hardening call, for example to make it slow or to await it. */
let harden = (path: string): Promise<void> => hardenPrivateAsync(path, "file", hardeningDeadlineMs);
export function setNativeLogHardeningForTest(wrap: (real: (path: string) => Promise<void>) => (path: string) => Promise<void>): void {
  harden = wrap(harden);
}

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

/** Appends output to the launch log in order, only to the file daemon.log still names. When the log
 *  would pass the limit, or its file is gone, one replacement starts: an empty private temporary file
 *  is hardened off the event loop while appends continue, then gets the newest `replacedOutput` and is
 *  renamed over the log. A failed write is never thrown to the logging caller. A failed replacement
 *  leaves the saved log as it was, appending continues up to `nativeDaemonLogBytes`, and the next
 *  attempt waits for another `replacedOutput` of output. */
function launchLog(file: string, header: Buffer) {
  const temporary = `${file}.${process.pid}.tmp`;
  let fd: number | undefined = openPrivateAppend(file);
  let kept: Buffer = Buffer.alloc(0);
  let pending: Buffer = Buffer.alloc(0);
  let gap = false;
  let size = 0;
  let failed = false;
  let sinceAttempt = 0;
  let replacing = false;
  const reopen = () => { try { fd = openPrivateAppend(file); } catch { fd = undefined; } };
  const named = (open: number): boolean => {
    const held = fstatSync(open, { bigint: true });
    const current = statSync(file, { bigint: true, throwIfNoEntry: false });
    return current !== undefined && current.ino === held.ino && current.dev === held.dev;
  };
  const publish = (): void => {
    const output = newest(kept, replacedOutput);
    writePrivateRecord(temporary, Buffer.concat([header, output]));
    if (fd !== undefined) closeSync(fd);
    fd = undefined;
    try { renameSync(temporary, file); } finally { reopen(); }
    size = output.length;
    pending = Buffer.alloc(0);
    gap = false;
  };
  const replace = (): void => {
    replacing = true;
    sinceAttempt = 0;
    const prepared = (async () => {
      rmSync(temporary, { force: true });
      createPrivateRecord(temporary, Buffer.alloc(0));
      await harden(temporary);
      publish();
    })();
    prepared.then(() => { failed = false; }, () => {
      failed = true;
      sinceAttempt = 0;
      try { rmSync(temporary, { force: true }); } catch { /* A later attempt replaces it. */ }
      if (fd === undefined) reopen();
    }).finally(() => { replacing = false; });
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
        const due = !replacing && (!failed || sinceAttempt >= replacedOutput);
        if ((gap || size + pending.length > outputLimit) && due) replace();
        flush();
      } catch { /* The output stays in memory until a later write can save it. */ }
    },
    close(): void {
      try { if (fd !== undefined) closeSync(fd); } catch { /* The process is exiting. */ }
      if (replacing) try { rmSync(temporary, { force: true }); } catch { /* The process is exiting. */ }
    },
  };
}

/** The time a stamped line starts with: UTC, ISO form, milliseconds. */
export const logTimePrefix = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z /;

/** Lines that stay as written, with no time in front. An app of an older version can read a service
 *  log that a newer install wrote, and it matches these lines whole. The launch line is written
 *  before any output and is not stamped either. */
const unstampedLines = ["daemon startup refused:", "daemon startup refusal code:"];

/** A JWT-shaped string. It is replaced on the whole line, never on a piece of one, so a string that
 *  arrives in two writes does not reach the log in part. */
const jwtShaped = /eyJ[A-Za-z0-9_.-]*/g;

/** Puts the time a line began in front of each complete line, and replaces any JWT-shaped string in
 *  it. A partial line waits for its end. */
function lineStamper() {
  let partial = "";
  let began = "";
  const stamp = (line: string): string => {
    const time = began;
    partial = "";
    began = "";
    const text = line.replace(jwtShaped, "<redacted>");
    return unstampedLines.some(prefix => text.startsWith(prefix)) ? `${text}\n` : `${time} ${text}\n`;
  };
  return {
    push(text: string): string {
      const now = new Date().toISOString();
      const pieces = text.split("\n");
      const rest = pieces.pop()!;
      let stamped = "";
      for (const piece of pieces) { began ||= now; stamped += stamp(partial + piece); }
      if (rest) { began ||= now; partial += rest; }
      return stamped;
    },
    flush: (): string => { if (!partial) return ""; return stamp(partial); },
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
  const tails: (() => string)[] = [];
  for (const stream of [process.stdout, process.stderr]) {
    const original = stream.write.bind(stream);
    const stamper = lineStamper();
    tails.push(stamper.flush);
    stream.write = ((chunk: string | Uint8Array, ...args: unknown[]) => {
      const stamped = stamper.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      if (stamped) log.write(Buffer.from(stamped));
      return Reflect.apply(original, stream, [chunk, ...args]);
    }) as typeof stream.write;
  }
  process.once("exit", () => {
    for (const tail of tails) { const text = tail(); if (text) log.write(Buffer.from(text)); }
    log.close();
  });
  if (!archived) process.stderr.write("daemon: could not save the previous service log\n");
}

let stampingInPlace = false;

/** launchd opens StandardOutPath with its own umask, so the log it creates is readable by others.
 *  It hands that file to the daemon as stdout and stderr, so the daemon puts the time in front of
 *  each line itself, as the lines pass through. The file is never replaced, bounded or archived,
 *  and the entry launchd holds stays as it is. */
export function privateLaunchdLog(state: string): void {
  closeSync(openPrivateAppend(nativeDaemonLog(state)));
  if (stampingInPlace) return;
  stampingInPlace = true;
  const tails: (() => void)[] = [];
  for (const stream of [process.stdout, process.stderr]) {
    const original = stream.write.bind(stream);
    const stamper = lineStamper();
    tails.push(() => { const text = stamper.flush(); if (text) Reflect.apply(original, stream, [text]); });
    stream.write = ((chunk: string | Uint8Array, ...args: unknown[]) => {
      const text = stamper.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      if (!text) {
        const done = args.find((arg): arg is () => void => typeof arg === "function");
        if (done) process.nextTick(done);
        return true;
      }
      return Reflect.apply(original, stream, [text, ...args]);
    }) as typeof stream.write;
  }
  process.once("exit", () => { for (const tail of tails) tail(); });
}
