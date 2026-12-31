/**
 * A one-shot Codex server and everything it started are gone when `askAppServer` returns, so the
 * folder it ran with can be deleted. The server here is a stand-in that leaves a child running inside
 * that folder with an open file, as Codex's own plugin sync does.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { askAppServer } from "../src/app-server-once.js";

const root = mkdtempSync(join(tmpdir(), "app-server-children-"));
let checks = 0;
let child = 0;
const check = (name: string, ok: boolean): void => { assert.ok(ok, name); checks++; console.log(`  ✓ ${name}`); };
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
const gone = async (pid: number): Promise<boolean> => {
  for (let turn = 0; turn < 100 && alive(pid); turn++) await new Promise((done) => setTimeout(done, 50));
  return !alive(pid);
};

const env: NodeJS.ProcessEnv = { ...process.env };
for (const key of Object.keys(env)) if (key.startsWith("COTAL_")) delete env[key];

// `node app-server` in this folder runs the stand-in, so the real call needs no other program.
writeFileSync(join(root, "app-server.js"), `
const { spawn } = require("node:child_process");
const { existsSync } = require("node:fs");
const { join } = require("node:path");
const home = process.env.CODEX_HOME;
const reply = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (id === 1) return reply({ id, result: {} });
  if (id !== 2) return;
  // Node on Windows ends an attached child with itself, which Codex does not do.
  spawn(process.execPath, [join(__dirname, "child.js")], { cwd: home, stdio: "ignore", windowsHide: true, detached: process.platform === "win32" });
  const ready = setInterval(() => {
    if (!existsSync(join(home, "child.pid"))) return;
    clearInterval(ready);
    if (method === "answers") reply({ id, result: { ok: true } });
    if (method === "refuses") reply({ id, error: { message: "refused" } });
  }, 20);
});
`);
writeFileSync(join(root, "child.js"), `
const { openSync, renameSync, writeFileSync } = require("node:fs");
openSync("held", "w");
writeFileSync("child.tmp", String(process.pid));
renameSync("child.tmp", "child.pid");
setInterval(() => {}, 1000);
`);

try {
  for (const [method, expected] of [["answers", undefined], ["refuses", /refused/], ["stays silent", /timed out/]] as const) {
    const home = join(root, method.replaceAll(" ", "-"));
    mkdirSync(home);
    const asked = askAppServer({ bin: process.execPath, env: { ...env, CODEX_HOME: home }, cwd: root, method, params: {}, boundMs: expected?.test("timed out") ? 15_000 : 30_000 });
    if (expected) await assert.rejects(asked, expected);
    else assert.deepEqual(await asked, { ok: true });
    child = Number(readFileSync(join(home, "child.pid"), "utf8"));
    check(`a server that ${method} leaves no child running`, child > 0 && await gone(child));
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
    check(`the folder of a server that ${method} can be deleted`, !existsSync(home));
  }
  console.log(`${checks} checks passed`);
} finally {
  if (child > 0 && alive(child)) process.kill(child, "SIGKILL"); // so a failed check is reported, not its folder
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
}
