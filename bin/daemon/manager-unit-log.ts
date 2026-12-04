import { appendFileSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { managerLogLines } from "./manager-children.js";

export function logManagerUnit(root: string): void {
  const file = join(root, "manager.log");
  const append = (line: string) => {
    const text = line.replace(/(https?:\/\/[^\s]+\/#t=)\S+/g, "$1<redacted>");
    try {
      const size = statSync(file, { throwIfNoEntry: false })?.size ?? 0;
      if (size + Buffer.byteLength(text) > 1024 * 1024) renameSync(file, `${file}.1`);
      appendFileSync(file, text, { mode: 0o600 });
    } catch { /* Diagnostics cannot stop the independent Manager. */ }
  };
  for (const stream of [process.stdout, process.stderr]) {
    const receive = managerLogLines(append);
    stream.write = ((chunk: string | Uint8Array, encoding?: BufferEncoding | (() => void), callback?: () => void) => {
      receive(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      queueMicrotask(() => (typeof encoding === "function" ? encoding : callback)?.());
      return true;
    }) as typeof stream.write;
  }
}
