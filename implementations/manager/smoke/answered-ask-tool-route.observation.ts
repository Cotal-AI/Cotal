/** Observe the managed connector tool route from accepted ask answer to the next turn at the seat. */
import { spawn } from "node:child_process";
import { resolve } from "node:path";

const child = spawn(process.execPath, [
  ...process.execArgv,
  resolve(import.meta.dirname, "run-owned-agents.smoke.ts"),
  "answered-ask-observation",
], { stdio: ["ignore", "pipe", "pipe"] });

let pending = "";
const wanted = /^(tool answer accepted|tool next turn at seat|tool gap ms):|^tool observation finished$/;
child.stdout!.on("data", (chunk: Buffer) => {
  pending += chunk.toString();
  const lines = pending.split("\n");
  pending = lines.pop() ?? "";
  for (const line of lines) if (wanted.test(line)) console.log(line);
});
child.stderr!.on("data", (chunk: Buffer) => process.stderr.write(chunk));

const exit = await new Promise<number>((resolveExit) => child.once("exit", (code) => resolveExit(code ?? 1)));
if (pending !== "" && wanted.test(pending)) console.log(pending);
if (exit !== 0) console.log(`tool observation error: fixture exited ${exit}`);
process.exitCode = exit;
