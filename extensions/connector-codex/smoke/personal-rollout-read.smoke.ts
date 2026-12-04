/** Personal Codex may report a saved rollout with the Windows extended-length prefix. Drive
 * the controller's actual thread/read path against a private app-server fixture. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, toNamespacedPath } from "node:path";
import { CodexController } from "../src/native-queue.js";

const home = mkdtempSync(join(tmpdir(), "cotal-personal-rollout-"));
const id = "fixture-thread";
const sessions = join(home, "sessions", "2026", "12", "03");
const file = join(sessions, `rollout-fixture-${id}.jsonl`);
const controller = new CodexController({ bin: process.execPath, codexHome: home, env: {} });
try {
  mkdirSync(sessions, { recursive: true });
  writeFileSync(file, JSON.stringify({ type: "session_meta", payload: { id } }) + "\n");
  writeFileSync(join(home, "app-server"), `
    const fs = require('node:fs'), path = require('node:path');
    const cwd = process.cwd();
    process.chdir(path.dirname(cwd)); // The fixture need not hold a Windows lock on the temporary home.
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { id, method, params } = JSON.parse(line);
      if (id === undefined) return;
      const result = method === 'thread/read' ? { thread: { id: params.threadId, cwd, path: fs.readFileSync(path.join(cwd, 'report'), 'utf8') } } : {};
      console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
    });`);
  const report = (path: string) => writeFileSync(join(home, "report"), path);
  report(file);
  assert.equal((await controller.read(id)).path, file);
  report(toNamespacedPath(join(home, "other", `rollout-fixture-${id}.jsonl`)));
  await assert.rejects(controller.read(id), /not in its own home/);
  const qualified = toNamespacedPath(file);
  if (process.platform === "win32") assert.notEqual(qualified, file);
  report(qualified);
  assert.equal((await controller.read(id)).path, file);
  writeFileSync(file, JSON.stringify({ type: "session_meta", payload: { id: "different" } }) + "\n");
  await assert.rejects(controller.read(id), /names another conversation/);
  console.log(`personal rollout: plain, different path, ${process.platform === "win32" ? "namespaced" : "native"}, and wrong thread checked`);
} finally {
  controller.close();
  // close() signals the app-server; Windows releases its working directory after process exit.
  await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
