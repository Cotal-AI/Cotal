/**
 * Which program started this server, read the way the personal plugin reads it: the Codex process
 * that starts a plugin server is its direct parent, and the queue controller is started from that
 * same executable. A copy of Node named like Codex stands in for Codex as the parent.
 *
 * Run: pnpm smoke:codex-parent-binary
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, linkSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const win = process.platform === "win32";
const source = pathToFileURL(fileURLToPath(new URL("../src/native-queue.ts", import.meta.url))).href;
const root = mkdtempSync(join(tmpdir(), "cotal-codex-parent-"));

/** Node under another name. A hard link is enough on Linux and macOS; a copy works everywhere. */
function impostor(name: string): string {
  const dir = join(root, String(Math.random()).slice(2));
  mkdirSync(dir);
  const path = join(dir, name);
  try { linkSync(process.execPath, path); } catch { copyFileSync(process.execPath, path); }
  return path;
}

/** Start `parent`, which starts a child that asks codexParentBinary() about its own parent. */
function ask(parent: string): { bin?: string; error?: string } {
  const child = `
    import { codexParentBinary } from ${JSON.stringify(source)};
    try { console.log(JSON.stringify({ bin: codexParentBinary() })); }
    catch (e) { console.log(JSON.stringify({ error: e.message })); }`;
  const relay = `
    const r = require("node:child_process").spawnSync(${JSON.stringify(process.execPath)},
      ["--import", ${JSON.stringify(import.meta.resolve("tsx"))}, "--input-type=module", "-e", ${JSON.stringify(child)}],
      { stdio: "inherit", windowsHide: true });
    process.exit(r.status ?? 1);`;
  const r = spawnSync(parent, ["-e", relay], { encoding: "utf8", timeout: 90_000, killSignal: "SIGKILL", windowsHide: true });
  assert.equal(r.status, 0, `${parent}: ${r.stdout}\n${r.stderr}`);
  const line = r.stdout.trim().split(/\r?\n/).at(-1) ?? "";
  return JSON.parse(line) as { bin?: string; error?: string };
}

let checks = 0;
try {
  const codex = impostor(win ? "codex.exe" : "codex");
  const started = performance.now();
  const answer = ask(codex);
  assert.equal(answer.bin?.toLowerCase(), codex.toLowerCase(), JSON.stringify(answer));
  checks++;
  console.log(`  codex parent read as ${answer.bin} in ${Math.round(performance.now() - started)} ms (parent and child start included)`);

  const node = impostor(win ? "node.exe" : "node");
  assert.deepEqual(ask(node), { error: "this Cotal server was not started by Codex" });
  checks++;

  if (win) {
    // Windows names the executable codex.exe; a different program whose name starts with codex is not it.
    assert.deepEqual(ask(impostor("codex-helper.exe")), { error: "this Cotal server was not started by Codex" });
    checks++;
    const upper = impostor("Codex.exe");
    assert.equal(ask(upper).bin?.toLowerCase(), upper.toLowerCase());
    checks++;
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
console.log(`codex-parent-binary smoke: ${checks} passed`);
