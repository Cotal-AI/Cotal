import { createHash } from "node:crypto";
import { readSync, writeSync } from "node:fs";
import { LOCAL_FORK_ROW_MAX_BYTES } from "@cotal-ai/core";

const CHUNK_BYTES = 256 * 1024;
const MAX_TRANSCRIPT_BYTES = 1024 * 1024 * 1024;
const LOCAL_COPY_TIME_MS = 15_000;

export class ClaudeTranscriptSizeError extends Error {}

export function claudeTranscriptDeadline(): number {
  return performance.now() + LOCAL_COPY_TIME_MS;
}

export function assertClaudeTranscriptSize(size: bigint): void {
  if (size > BigInt(MAX_TRANSCRIPT_BYTES))
    throw new ClaudeTranscriptSizeError(`The Claude transcript is ${size} bytes. The local copy limit is ${MAX_TRANSCRIPT_BYTES} bytes (1 GiB).`);
}

function* transcriptChunks(fd: number, size: bigint, deadline: number): Generator<Buffer> {
  assertClaudeTranscriptSize(size);
  const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
  const end = Number(size);
  for (let offset = 0; offset < end;) {
    if (performance.now() > deadline)
      throw new ClaudeTranscriptSizeError(`Reading the ${size}-byte Claude transcript exceeded the ${LOCAL_COPY_TIME_MS / 1000}-second local read limit. Try again when the project drive is less busy.`);
    const count = readSync(fd, buffer, 0, Math.min(end - offset, buffer.length), offset);
    if (!count) throw new Error("the Claude transcript ended during the read");
    offset += count;
    yield buffer.subarray(0, count);
  }
}

/** Hold only one native record across chunk boundaries, with strict UTF-8 and a final newline. */
export function* claudeTranscriptLines(fd: number, size: bigint, hash?: ReturnType<typeof createHash>, deadline = claudeTranscriptDeadline(),
  copyChunk?: (chunk: Uint8Array) => void): Generator<string> {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const parts: Buffer[] = [];
  let pending = 0;
  for (const chunk of transcriptChunks(fd, size, deadline)) {
    hash?.update(chunk);
    copyChunk?.(chunk);
    let start = 0;
    for (let newline = chunk.indexOf(10); newline !== -1; newline = chunk.indexOf(10, start)) {
      const line = chunk.subarray(start, newline);
      checkLineSize(pending + line.length);
      yield decoder.decode(parts.length ? Buffer.concat([...parts, line], pending + line.length) : line);
      parts.length = 0;
      pending = 0;
      start = newline + 1;
    }
    if (start < chunk.length) {
      pending += chunk.length - start;
      checkLineSize(pending);
      parts.push(Buffer.from(chunk.subarray(start)));
    }
  }
  if (pending) throw new Error("the Claude transcript has an incomplete last line");
}

function checkLineSize(bytes: number): void {
  if (bytes > LOCAL_FORK_ROW_MAX_BYTES) throw new ClaudeTranscriptRowSizeError(bytes);
}

export class ClaudeTranscriptRowSizeError extends ClaudeTranscriptSizeError {
  constructor(readonly bytes: number) {
    super(`A Claude transcript record is at least ${bytes} bytes. The per-record copy limit is ${LOCAL_FORK_ROW_MAX_BYTES} bytes (64 MiB).`);
  }
}

/** Read the approved inode a second time without reopening its name. */
export function assertClaudeTranscriptDigest(fd: number, size: bigint, digest: string, deadline: number): void {
  const hash = createHash("sha256");
  for (const chunk of transcriptChunks(fd, size, deadline)) hash.update(chunk);
  if (hash.digest("hex") !== digest) throw new Error("the Claude transcript changed during the copy");
}

export function writeTranscriptBytes(fd: number, bytes: Buffer): void {
  for (let offset = 0; offset < bytes.length;) {
    const count = writeSync(fd, bytes, offset, bytes.length - offset);
    if (!count) throw new Error("the Claude transcript copy stopped during the write");
    offset += count;
  }
}
