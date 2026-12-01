/** Bounded native-service output, retained when Task Scheduler has no terminal to show it in. */
import { closeSync, writeSync } from "node:fs";
import { join } from "node:path";
import { openPrivateAppend, writePrivateRecord, writeSecretFile, writeSecretFileAtomic } from "@cotal-ai/core";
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

/** Keep the launch's latest output within the limit. A write that fails is never thrown to the
 *  logging caller: the next write rewrites the whole file from what it keeps in memory. */
function boundedAppender(fd: number, file: string, header: Buffer): (bytes: Buffer) => void {
  let kept = Buffer.alloc(0);
  let rewrite = false;
  return (bytes) => {
    kept = Buffer.concat([kept, bytes]);
    if (kept.length > outputLimit) {
      const start = kept.length - outputLimit / 2;
      const newline = kept.indexOf(10, start);
      kept = kept.subarray(newline >= 0 && newline < kept.length - 1 ? newline + 1 : start);
      rewrite = true;
    }
    try {
      if (!rewrite) rewrite = writeSync(fd, bytes) < bytes.length;
      else {
        writePrivateRecord(file, Buffer.concat([header, kept]));
        rewrite = false;
      }
    } catch {
      rewrite = true;
    }
  };
}

/** Start a fresh private log for this launch. Keep stdout/stderr behavior for manual diagnosis. */
export function captureNativeDaemonOutput(state: string): void {
  if (capturing) return;
  const file = nativeDaemonLog(state);
  const archived = archivePreviousLog(state, file);
  const header = Buffer.from(`daemon service launch ${new Date().toISOString()}\n`);
  writeSecretFile(file, header);
  const fd = openPrivateAppend(file);
  capturing = true;
  const append = boundedAppender(fd, file, header);
  for (const stream of [process.stdout, process.stderr]) {
    const original = stream.write.bind(stream);
    stream.write = ((chunk: string | Uint8Array, ...args: unknown[]) => {
      const text = (typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"))
        .replace(/eyJ[A-Za-z0-9_.-]*/g, "<redacted>");
      append(Buffer.from(text));
      return Reflect.apply(original, stream, [chunk, ...args]);
    }) as typeof stream.write;
  }
  process.once("exit", () => closeSync(fd));
  if (!archived) process.stderr.write("daemon: could not save the previous service log\n");
}

/** launchd opens StandardOutPath with its own umask, so the log it creates is readable by others. */
export function privateLaunchdLog(state: string): void {
  closeSync(openPrivateAppend(nativeDaemonLog(state)));
}
