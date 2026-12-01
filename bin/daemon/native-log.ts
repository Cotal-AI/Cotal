/** Bounded native-service output, retained when Task Scheduler has no terminal to show it in. */
import { closeSync, renameSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import { createPrivateRecord, hardenPrivate, openPrivateAppend, writeSecretFile, writeSecretFileAtomic } from "@cotal-ai/core";
import { readLocalRecordSource } from "@cotal-ai/workspace";

export const nativeDaemonLog = (state: string): string => join(state, "daemon.log");
export const previousNativeDaemonLog = (state: string): string => join(state, "daemon.previous.log");
const outputLimit = 64 * 1024;
let capturing = false;

function archivePreviousLog(state: string, file: string): boolean {
  try {
    const previous = readLocalRecordSource(file, outputLimit + 128, true);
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

/** Appends each write to the launch log. When the log would pass the limit, it is replaced through a
 *  temporary file, hardened like the launch log, by the newest output that fits. A failed replacement
 *  leaves the saved log as it was, and later writes append to the published file. A failed write is
 *  never thrown to the logging caller: the next write replaces the log from the output kept in memory. */
function launchLog(file: string, header: Buffer) {
  let fd: number | undefined = openPrivateAppend(file);
  let kept: Buffer = Buffer.alloc(0);
  let size = 0;
  let replace = false;
  const reopen = () => { try { fd = openPrivateAppend(file); } catch { fd = undefined; } };
  const publish = (): void => {
    const temporary = `${file}.${process.pid}.tmp`;
    rmSync(temporary, { force: true });
    try {
      createPrivateRecord(temporary, Buffer.concat([header, kept]));
      hardenPrivate(temporary, "file");
      const old = fd;
      fd = undefined;
      if (old !== undefined) closeSync(old);
      renameSync(temporary, file);
    } catch (error) {
      rmSync(temporary, { force: true });
      throw error;
    } finally {
      if (fd === undefined) reopen();
    }
    size = kept.length;
    replace = fd === undefined;
  };
  return {
    write(bytes: Buffer): void {
      kept = newest(Buffer.concat([kept, bytes]), outputLimit);
      try {
        if (replace || fd === undefined || size + bytes.length > outputLimit) return publish();
        const written = writeSync(fd, bytes);
        size += written;
        replace = written < bytes.length;
      } catch {
        replace = true;
      }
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
