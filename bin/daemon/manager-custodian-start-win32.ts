import { closeSync, openSync, writeSync } from "node:fs";
import { writeSecretFileCreateOnly } from "@cotal-ai/core";

const file = process.argv[2];
if (process.platform !== "win32" || !file) throw new Error("Missing Windows Manager receipt");
const log = `${file}.startup.log`;
writeSecretFileCreateOnly(log, "Windows Manager custodian entered Node\n");
const fd = openSync(log, "a");
for (const stream of [process.stdout, process.stderr]) {
  stream.write = ((chunk: string | Uint8Array, encoding?: BufferEncoding | (() => void), callback?: () => void) => {
    writeSync(fd, typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    queueMicrotask(() => (typeof encoding === "function" ? encoding : callback)?.());
    return true;
  }) as typeof stream.write;
}
try { await import("./manager-custodian-win32.js"); }
catch (error) { console.error(error); process.exitCode = 1; }
finally { process.once("exit", () => closeSync(fd)); }
