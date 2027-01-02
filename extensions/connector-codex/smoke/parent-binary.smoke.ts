/**
 * Which program started this server, read the way the personal plugin reads it: the Codex process
 * that starts a plugin server is its direct parent, and the queue controller is started from that
 * same executable. A copy of Node named like Codex stands in for Codex as the parent.
 *
 * Run: pnpm smoke:codex-parent-binary
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, linkSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CodexController } from "../src/native-queue.js";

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
function ask(parent: string, replace = false): { bin?: string; error?: string } {
  const child = `
    import { codexParentBinary } from ${JSON.stringify(source)};
    try { console.log(JSON.stringify({ bin: codexParentBinary() })); }
    catch (e) { console.log(JSON.stringify({ error: e.message })); }`;
  const relay = `
    if (${replace}) {
      const fs = require("node:fs");
      const path = ${JSON.stringify(parent)};
      fs.unlinkSync(path);
      fs.copyFileSync(${JSON.stringify(process.execPath)}, path);
    }
    const r = require("node:child_process").spawnSync(${JSON.stringify(process.execPath)},
      ["--import", ${JSON.stringify(import.meta.resolve("tsx"))}, "--input-type=module", "-e", ${JSON.stringify(child)}],
      { stdio: "inherit", windowsHide: true });
    process.exit(r.status ?? 1);`;
  const r = spawnSync(parent, ["-e", relay], { encoding: "utf8", timeout: 90_000, killSignal: "SIGKILL", windowsHide: true });
  assert.equal(r.status, 0, `${parent}: ${r.stdout}\n${r.stderr}`);
  const line = r.stdout.trim().split(/\r?\n/).at(-1) ?? "";
  return JSON.parse(line) as { bin?: string; error?: string };
}

/** The first controller rejects initialize and keeps its stdio open. The next supports the queue. */
async function queueAfterRefusedInitialize(): Promise<void> {
  writeFileSync(join(root, "app-server"), `
const { appendFileSync, existsSync, writeFileSync } = require('node:fs');
const { createInterface } = require('node:readline');
const first = !existsSync('started');
writeFileSync('started', process.argv.slice(2).join(' '));
let initialized = false;
const failedReads = new Set();
const queued = [];
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  const reply = (body) => console.log(JSON.stringify({ jsonrpc: '2.0', id, ...body }));
  if (method === 'initialize' && first) return reply({ error: { code: -32603, message: 'fixture private text' } });
  if (method === 'initialize') return reply({ result: {} });
  if (method === 'initialized') { initialized = true; return; }
  if (!initialized) return reply({ error: { code: -32603, message: 'not initialized' } });
  if (method === 'thread/read') return reply({ result: { thread: { id: params.threadId, cwd: process.cwd() } } });
  if (method === 'thread/queue/list') {
    if (params.threadId === 'missing-queue') return reply({ error: { code: -32601, message: 'fixture private text' } });
    // What Codex 0.144.0 answers.
    if (params.threadId === 'older-codex') return reply({ error: { code: -32600, message: 'Invalid request: unknown variant \`thread/queue/list\`, expected one of \`initialize\`, \`thread/start\`' } });
    if (params.threadId === 'other-invalid') return reply({ error: { code: -32600, message: 'Invalid request: unknown variant \`nothing\`, expected one of \`asc\`, \`desc\`' } });
    if (['retry-queue', 'retry-wake'].includes(params.threadId) && !failedReads.has(params.threadId)) {
      failedReads.add(params.threadId);
      return reply({ error: { code: -32603, message: 'fixture private text' } });
    }
    return reply({ result: { data: queued } });
  }
  if (method === 'thread/queue/add') {
    queued.push({ id: 'submission', clientUserMessageId: params.clientUserMessageId });
    if (params.threadId === 'uncertain-wake') {
      appendFileSync('uncertain-adds', 'add\\n');
      return reply({ error: { code: -32603, message: 'fixture private text' } });
    }
    return reply({ result: {} });
  }
  reply({ error: { code: -32601, message: 'unexpected request' } });
});`);
  const cwd = process.cwd();
  const env = process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {};
  const controller = new CodexController({ bin: process.execPath, codexHome: root, env });
  try {
    process.chdir(root);
    await assert.rejects(controller.read("fixture-thread"), { message: "Codex refused the request" });
    console.log("  ✓ a refused initialize is reported without copying Codex's error text");
    const read = await controller.read("fixture-thread").catch(() => undefined);
    assert.equal(read?.id, "fixture-thread", "a later thread read starts a fresh controller after a refused initialize");
    assert.equal(readFileSync(join(root, "started"), "utf8"), "-c features.plugins=false");
    console.log("  ✓ the controller's server runs with plugins off, so it updates none that the person's Codex has loaded");
    await controller.supported("fixture-thread");
    assert.equal(await controller.offer("fixture-thread", "cotal-wake-fixture-", "fixture notice"), true);
    assert.equal(await controller.offer("fixture-thread", "cotal-wake-fixture-", "fixture notice"), false);
    console.log("  ✓ the replacement controller queues one notice and suppresses a duplicate");
    await assert.rejects(controller.supported("missing-queue"), {
      message: "this Codex cannot queue a turn for this conversation; update Codex to a release with thread/queue/add",
    });
    await assert.rejects(controller.supported("older-codex"), {
      message: "this Codex cannot queue a turn for this conversation; update Codex to a release with thread/queue/add",
    }, "a Codex from before the queue must ask for an update");
    await assert.rejects(controller.supported("other-invalid"), {
      message: "Codex could not read this conversation's queue; retry cotal_connect in the same conversation",
    }, "another refused request must not ask for an update");
    console.log("  ✓ a missing queue method asks for an update, in the words of a newer and an older Codex");
    await assert.rejects(controller.supported("retry-queue"), {
      message: "Codex could not read this conversation's queue; retry cotal_connect in the same conversation",
    }, "a failed queue read must not ask for a Codex upgrade");
    await controller.supported("retry-queue");
    console.log("  ✓ a failed queue read gives retry guidance without copying Codex's error text");
    await assert.rejects(controller.offer("uncertain-wake", "uncertain-wake-", "fixture notice"), {
      message: "Codex refused the request (thread/queue/add)",
    });
    assert.equal(await controller.offer("uncertain-wake", "uncertain-wake-", "fixture notice"), false);
    assert.equal(readFileSync(join(root, "uncertain-adds"), "utf8"), "add\n");
    console.log("  ✓ a queue add with an unconfirmed result is not replayed");
    const queued = await controller.offer("retry-wake", "retry-wake-", "fixture notice").catch(() => false);
    assert.equal(queued, true, "a single wake offer recovers after an internal error in its queue read");
    assert.equal(await controller.offer("retry-wake", "retry-wake-", "fixture notice"), false);
    console.log("  ✓ one failed read does not drop the wake notice or add a duplicate");
  } finally {
    controller.close();
    process.chdir(cwd);
  }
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

  if (process.platform === "linux") {
    assert.deepEqual(ask(codex, true), {
      error: "Codex was updated or moved while this conversation was open. Restart Codex and reopen this conversation.",
    });
    checks++;
    const literal = impostor("codex (deleted)");
    assert.deepEqual(ask(literal), { bin: literal });
    checks++;
  }

  if (win) {
    // Windows names the executable codex.exe; a different program whose name starts with codex is not it.
    assert.deepEqual(ask(impostor("codex-helper.exe")), { error: "this Cotal server was not started by Codex" });
    checks++;
    const upper = impostor("Codex.exe");
    assert.equal(ask(upper).bin?.toLowerCase(), upper.toLowerCase());
    checks++;
  }
  await queueAfterRefusedInitialize();
  checks += 6;
} finally {
  // Windows keeps the folder until the controller's stopped process, which ran in it, is gone. Node 22's rmSync does
  // not retry a busy folder, whatever maxRetries says.
  await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
}
console.log(`codex-parent-binary smoke: ${checks} passed`);
