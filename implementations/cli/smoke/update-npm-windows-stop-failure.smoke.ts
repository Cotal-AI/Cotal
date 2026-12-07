/** Two cells about how a Windows npm call is stopped (see update-npm-windows-tree.smoke.ts for the stop that works).
 * 1. On every platform, by reading the source: the code that ends the process tree under cmd.exe uses the system taskkill by absolute path,
 *    hides its window, and touches nothing of the native Windows identity binding, so it maps nothing of the installed tree in this process.
 * 2. On Windows only: when the tree cannot be ended (the system folder is not there to run taskkill from), the call still returns within a
 *    bound, with its error and stopped set, and never as a pass.
 * Cell 2 has no red of its own: it passes only with the failure handling, and no run of the code without it was made.
 * Run: pnpm exec tsx implementations/cli/smoke/update-npm-windows-stop-failure.smoke.ts
 */
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { delimiter, join } from "node:path";
import { emitSentinel } from "@cotal-ai/smoke-kit";
import { runNpmAsync, type CommandResult } from "../src/commands/update-process.js";

let passed = 0;
const check = (name: string, ok: boolean, detail?: unknown): void => {
  if (!ok) console.error(`  ✗ ${name}`, detail ?? "");
  assert.ok(ok, name);
  passed++;
  console.log(`  ✓ ${name}`);
};
const sleep = (ms: number) => new Promise(done => setTimeout(done, ms));

{
  // A Windows checkout may carry CRLF line endings, so the text is normalized once and every pattern below reads LF. The file is found from this
  // file's own location, not the working directory.
  const source = readFileSync(fileURLToPath(new URL("../src/commands/update-process.ts", import.meta.url)), "utf8").replace(/\r\n/g, "\n");
  /** The text of one top-level function, from its first line to the closing brace at the start of a line. */
  const bodyOf = (name: string): string => {
    const start = source.search(new RegExp(`^(?:export )?(?:async )?function ${name}\\(`, "m"));
    if (start < 0) return "";
    const end = source.indexOf("\n}\n", start);
    return end < 0 ? "" : source.slice(start, end + 3);
  };
  const ending = bodyOf("endWindowsTree"), stopping = bodyOf("stopWindowsTree");
  check("Windows stop: the function that ends the tree under cmd.exe exists", ending !== "" && stopping !== "", { ending: ending.length, stopping: stopping.length });
  const both = ending + stopping;
  check("Windows stop: it runs taskkill by an absolute path under the system folder, never through PATH", /win32\.join\(root, "System32", "taskkill\.exe"\)/.test(ending) && !/spawn\(\s*["'`]taskkill/.test(both), ending.slice(0, 200));
  check("Windows stop: it uses the tree flag on the process id of its own child", /\["\/T", "\/F", "\/PID", String\(child\.pid\)\]/.test(ending));
  const spawns = both.match(/\bspawn\(/g)?.length ?? 0;
  const hidden = both.match(/windowsHide: true/g)?.length ?? 0;
  check("Windows stop: every process it launches is launched with windowsHide: true", spawns >= 1 && hidden >= spawns, { spawns, hidden });
  check("Windows stop: it names no part of the native Windows identity binding and no job object, so nothing of the installed tree is mapped by it", !/win32-process|win32ProcessBinding|readWindowsBinding|nativeWin32CreationToken|creation\.node|JobObject|processTree|require\(|import\(/.test(both), both.match(/win32-process|win32ProcessBinding|readWindowsBinding|nativeWin32CreationToken|creation\.node|JobObject|processTree|require\(|import\(/)?.[0]);
  check("Windows stop: it refuses to name a process that has already exited", /child\.exitCode !== null \|\| child\.signalCode !== null/.test(ending));
}

if (process.platform !== "win32") {
  console.log(`skipped on ${process.platform}: the Windows stop failing because taskkill cannot be run exists only on Windows`);
} else {
  const BOUND_MS = 11_000;
  const START_MS = 30_000;
  const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; } };
  const waitFor = async (test: () => boolean, ms: number): Promise<boolean> => {
    for (const end = Date.now() + ms; !test() && Date.now() < end;) await sleep(20);
    return test();
  };
  const root = mkdtempSync(join(tmpdir(), "update-npm-stop-failure-"));
  const bin = join(root, "bin");
  const cache = join(root, "cache");
  mkdirSync(bin, { recursive: true });
  mkdirSync(cache, { recursive: true });
  copyFileSync(process.execPath, join(bin, "node.exe"));
  writeFileSync(join(bin, "npm.cmd"), '@"%~dp0node.exe" "%~dp0hang.js" %*\r\n');
  writeFileSync(join(bin, "hang.js"), `const fs = require("node:fs");
const dir = process.env.SMOKE_TREE_DIR;
fs.writeFileSync(dir + "\\\\record.json", JSON.stringify({ node: process.pid, cmd: process.ppid }));
while (!fs.existsSync(dir + "\\\\release")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
`);
  interface Tree { readonly node: number; readonly cmd: number }
  const recorded = (): Tree | undefined => {
    try { return JSON.parse(readFileSync(join(root, "record.json"), "utf8")) as Tree; } catch { return undefined; }
  };

  const saved = { PATH: process.env.PATH, SMOKE_TREE_DIR: process.env.SMOKE_TREE_DIR, SystemRoot: process.env.SystemRoot };
  process.env.PATH = `${bin}${delimiter}${saved.PATH ?? ""}`;
  process.env.SMOKE_TREE_DIR = root;
  const controller = new AbortController();
  let pending: Promise<CommandResult | "hung"> | undefined;
  let tree: Tree | undefined;
  try {
    const call = runNpmAsync(["view", "cotal-ai@9.9.9", "--json"], cache, false, controller.signal);
    const started = await waitFor(() => recorded() !== undefined, START_MS);
    tree = recorded();
    check(`stop failure: the stand-in npm was started by the call within ${START_MS} ms`, started && tree !== undefined, { started });
    // The stop reads SystemRoot in the same turn as the abort, so it is put back at once: nothing else in this process runs with it missing.
    process.env.SystemRoot = join(root, "no-such-system-folder");
    try { controller.abort(); } finally { if (saved.SystemRoot === undefined) delete process.env.SystemRoot; else process.env.SystemRoot = saved.SystemRoot; }
    pending = Promise.race([call, sleep(BOUND_MS).then(() => "hung" as const)]);
    const result = await pending;
    const settled = result !== "hung";
    console.log(`  stop failure: ${settled ? "call returned" : `call still running after ${BOUND_MS} ms`}; status: ${settled ? result.status : "-"}; stopped: ${settled ? result.stopped : "-"}; error: ${settled ? result.error : "-"}`);
    check(`stop failure: the call returns within ${BOUND_MS} ms although the tree could not be ended`, settled, "hung");
    if (settled) {
      check("stop failure: it is not a pass: no zero status, and it says it was stopped", result.status !== 0 && result.stopped === true, { status: result.status, stopped: result.stopped });
      check("stop failure: it says the tree could not be ended and why", /could not end the npm process tree under cmd\.exe/.test(result.error ?? "") && /SystemRoot|taskkill/.test(result.error ?? ""), result.error);
    }
  } finally {
    // Only the pids this cell recorded from its own stand-in are ended, never a process found by name.
    writeFileSync(join(root, "release"), "1");
    const ended = tree === undefined ? true : await waitFor(() => !alive(tree!.node) && !alive(tree!.cmd), 3000);
    if (!ended && tree) for (const pid of [tree.node, tree.cmd]) { try { if (alive(pid)) process.kill(pid, "SIGKILL"); } catch { /* it ended meanwhile */ } }
    if (pending) await Promise.race([pending.catch(() => undefined), sleep(3000)]);
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

console.log(`\n${passed} passed, 0 failed`);
emitSentinel({ passed, failed: 0 });
