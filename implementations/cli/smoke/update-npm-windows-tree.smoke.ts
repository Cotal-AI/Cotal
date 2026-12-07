/** On Windows npm runs as npm.cmd under cmd.exe, so the child that runNpmAsync holds is cmd.exe and the node.exe running npm is below it.
 * Asking a call to stop ends the child only. This cell puts a stand-in npm.cmd on PATH whose node.exe never exits, runs the real
 * runNpmAsync against it with an AbortSignal of its own, aborts it, and expects the call to settle within a bound and no process of that
 * tree to be left. It calls runNpmAsync directly, outside withWindowsUpdateIdentity, so it shows nothing about whether a fix leaves the
 * installed node unmapped in this process. Windows only: elsewhere it says so by name and ends.
 * Run: pnpm exec tsx implementations/cli/smoke/update-npm-windows-tree.smoke.ts
 */
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { emitSentinel } from "@cotal-ai/smoke-kit";
import { runNpmAsync, type CommandResult } from "../src/commands/update-process.js";

if (process.platform !== "win32") {
  console.log(`skipped on ${process.platform}: the process tree under cmd.exe that this cell stops exists only on Windows`);
} else {
  const BOUND_MS = 6000;
  const START_MS = 30_000;
  let passed = 0;
  const check = (name: string, ok: boolean, detail?: unknown): void => {
    if (!ok) console.error(`  ✗ ${name}`, detail ?? "");
    assert.ok(ok, name);
    passed++;
    console.log(`  ✓ ${name}`);
  };
  const sleep = (ms: number) => new Promise(done => setTimeout(done, ms));
  const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; } };
  const waitFor = async (test: () => boolean, ms: number): Promise<boolean> => {
    for (const end = Date.now() + ms; !test() && Date.now() < end;) await sleep(20);
    return test();
  };

  // The stand-in: npm.cmd starts node.exe on hang.js, as the real npm.cmd starts node.exe on npm's script. hang.js records its own pid and
  // its parent's (cmd.exe), then waits until the cell writes the release file, and exits with nothing on stdout.
  const root = mkdtempSync(join(tmpdir(), "update-npm-tree-"));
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

  const saved = { PATH: process.env.PATH, SMOKE_TREE_DIR: process.env.SMOKE_TREE_DIR };
  process.env.PATH = `${bin}${delimiter}${saved.PATH ?? ""}`;
  process.env.SMOKE_TREE_DIR = root;
  const controller = new AbortController();
  let pending: Promise<CommandResult | "hung"> | undefined;
  let tree: Tree | undefined;
  try {
    const call = runNpmAsync(["view", "cotal-ai@9.9.9", "--json"], cache, false, controller.signal);
    const started = await waitFor(() => recorded() !== undefined, START_MS);
    tree = recorded();
    check(`stop on the npm.cmd tree: the stand-in npm was started by the call within ${START_MS} ms`, started && tree !== undefined, { started });
    controller.abort();
    pending = Promise.race([call, sleep(BOUND_MS).then(() => "hung" as const)]);
    const settled = await pending;
    // Give the tree a moment after the call returns, so a process that is only slow to go is not read as left behind.
    const nodeGone = settled === "hung" ? !alive(tree!.node) : await waitFor(() => !alive(tree!.node), 2000);
    const nodeLeft = !nodeGone;
    const cmdLeft = alive(tree!.cmd);
    console.log(`  stop on the npm.cmd tree: ${settled === "hung" ? `call still running after ${BOUND_MS} ms` : "call settled"}; recorded node alive: ${nodeLeft}; cmd.exe alive: ${cmdLeft}`);
    check(`stop on the npm.cmd tree: a stopped call settles within ${BOUND_MS} ms and no process of its tree is left`, settled !== "hung" && !nodeLeft && !cmdLeft, { settled: settled === "hung" ? "hung" : "settled", nodeLeft, cmdLeft });
  } finally {
    // Leave the runner clean. Release the stand-in so its loop ends by itself, give it a moment, and only then end the pids it recorded:
    // the ones this cell started, never a process found by name.
    writeFileSync(join(root, "release"), "1");
    const ended = tree === undefined ? true : await waitFor(() => !alive(tree!.node) && !alive(tree!.cmd), 3000);
    if (!ended && tree) for (const pid of [tree.node, tree.cmd]) { try { if (alive(pid)) process.kill(pid, "SIGKILL"); } catch { /* it ended meanwhile */ } }
    if (pending) await Promise.race([pending.catch(() => undefined), sleep(3000)]);
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
  console.log(`\n${passed} passed, 0 failed`);
  emitSentinel({ passed, failed: 0 });
}
