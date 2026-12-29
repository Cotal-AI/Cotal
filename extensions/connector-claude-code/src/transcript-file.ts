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

function* transcriptChunks(fd: number, size: bigint, deadline: number | null, checkOwner?: () => void): Generator<Buffer> {
  if (deadline !== null) assertClaudeTranscriptSize(size);
  const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
  for (let offset = 0n; offset < size;) {
    checkOwner?.();
    if (deadline !== null && performance.now() > deadline)
      throw new ClaudeTranscriptSizeError(`Reading the ${size}-byte Claude transcript exceeded the ${LOCAL_COPY_TIME_MS / 1000}-second local read limit. Try again when the project drive is less busy.`);
    const count = readSync(fd, buffer, 0, Math.min(Number(size - offset), buffer.length), offset);
    if (!count) throw new Error("the Claude transcript ended during the read");
    offset += BigInt(count);
    yield buffer.subarray(0, count);
  }
}

/** Hold only one native record across chunk boundaries, with strict UTF-8 and a final newline. */
export function* claudeTranscriptLines(fd: number, size: bigint, hash?: ReturnType<typeof createHash>, deadline: number | null = claudeTranscriptDeadline(),
  copyChunk?: (chunk: Uint8Array) => void, checkOwner?: () => void): Generator<string> {
  const records = new ClaudeLineReader();
  for (const chunk of transcriptChunks(fd, size, deadline, checkOwner)) {
    hash?.update(chunk);
    copyChunk?.(chunk);
    yield* records.lines(chunk);
  }
  if (records.pending) throw new Error("the Claude transcript has an incomplete last line");
}

/** Async prefix reads use the same complete-record and UTF-8 rules as the copy worker. */
export async function* claudeListingLines(file: import("node:fs/promises").FileHandle, size: bigint): AsyncGenerator<string> {
  const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
  const records = new ClaudeLineReader();
  for (let offset = 0n; offset < size;) {
    const { bytesRead } = await file.read(buffer, 0, Math.min(Number(size - offset), buffer.length), Number(offset));
    // The catalog skips a changing record. Its caller also compares the file stamp after a match.
    if (!bytesRead) return;
    yield* records.lines(buffer.subarray(0, bytesRead));
    offset += BigInt(bytesRead);
  }
}

class ClaudeLineReader {
  readonly decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  readonly parts: Buffer[] = [];
  pending = 0;

  *lines(chunk: Buffer): Generator<string> {
    const { decoder, parts } = this;
    let start = 0;
    for (let newline = chunk.indexOf(10); newline !== -1; newline = chunk.indexOf(10, start)) {
      const line = chunk.subarray(start, newline);
      const length = this.pending + line.length;
      checkLineSize(length);
      yield decoder.decode(parts.length ? Buffer.concat([...parts, line], length) : line);
      parts.length = 0;
      this.pending = 0;
      start = newline + 1;
    }
    if (start < chunk.length) {
      this.pending += chunk.length - start;
      checkLineSize(this.pending);
      parts.push(Buffer.from(chunk.subarray(start)));
    }
  }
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
export function assertClaudeTranscriptDigest(fd: number, size: bigint, digest: string, deadline: number | null, checkOwner?: () => void): void {
  const hash = createHash("sha256");
  for (const chunk of transcriptChunks(fd, size, deadline, checkOwner)) hash.update(chunk);
  if (hash.digest("hex") !== digest) throw new Error("the Claude transcript changed during the copy");
}

export function writeTranscriptBytes(fd: number, bytes: Buffer): void {
  for (let offset = 0; offset < bytes.length;) {
    const count = writeSync(fd, bytes, offset, bytes.length - offset);
    if (!count) throw new Error("the Claude transcript copy stopped during the write");
    offset += count;
  }
}
