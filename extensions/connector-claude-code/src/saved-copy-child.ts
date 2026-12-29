import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { ClaudeTranscriptSizeError } from "./transcript-file.js";

const WORKER = resolve(import.meta.dirname, "../dist/saved-copy-worker.cjs");

export function runClaudeTranscriptChild(input: number, size: bigint, cwd: string, source: string,
  copy?: { output: number; destination: string; revision?: string; recordedCwd?: string }): Promise<void> {
  const request = JSON.stringify({ size: String(size), owner: process.pid, cwd, source, destination: copy?.destination, revision: copy?.revision, recordedCwd: copy?.recordedCwd });
  const stdio = ["pipe", "pipe", "ignore", input, ...(copy ? [copy.output] : [])] as const;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [WORKER], { env: {}, stdio: [...stdio], windowsHide: true });
    let response = "";
    child.stdout?.setEncoding("utf8").on("data", (text: string) => {
      response += text;
      if (response.length > 512) child.kill();
    });
    child.stdin?.on("error", () => { child.kill(); });
    child.stdin?.end(request);
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) return resolve();
      if (response === "disk\n") return reject(Object.assign(new Error("Claude project drive is full"), { code: "ENOSPC" }));
      const record = /^record\n(A Claude transcript record is at least \d+ bytes\. The per-record copy limit is 67108864 bytes \(64 MiB\)\.)\n$/.exec(response);
      reject(record ? new ClaudeTranscriptSizeError(record[1]) : new Error("the Claude transcript worker could not verify the conversation"));
    });
  });
}
