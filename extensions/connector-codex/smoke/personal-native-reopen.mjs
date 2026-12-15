/** Run with Node, a native Codex executable and a built or published dist/personal.js.
 * Codex creates the rollout, reopens it and starts the actual MCP server. Only the identity
 * command is a stand-in: it records a request for approval and refuses without contacting a mesh. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";

const [bin, bundle] = process.argv.slice(2);
assert.ok(bin && isAbsolute(bin) && bundle && isAbsolute(bundle), "supply absolute paths to native Codex and dist/personal.js");
const root = mkdtempSync(join(tmpdir(), "codex-personal-reopen-"));
const home = join(root, "home"), codex = join(root, "codex"), cwd = join(root, "workspace"), plugin = join(root, "plugin");
const entry = join(plugin, "personal.js"), receipt = join(root, "request.json"), config = join(codex, "config.toml");
const env = { HOME: home, USERPROFILE: home, CODEX_HOME: codex, APPDATA: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home,
  TEMP: root, TMP: root, TMPDIR: root, DO_NOT_TRACK: "1", PATH: process.env.PATH,
  HTTP_PROXY: "http://127.0.0.1:1", HTTPS_PROXY: "http://127.0.0.1:1", NO_PROXY: "127.0.0.1,localhost" };
for (const key of ["SystemRoot", "WINDIR", "COMSPEC", "PATHEXT"]) if (process.env[key]) env[key] = process.env[key];

// Only one outstanding request. Ignore notifications and never print native diagnostics or thread data.
async function openServer() {
  const child = spawn(bin, ["app-server"], { cwd, env, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
  const closed = once(child, "close");
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let next = 0;
  async function call(method, params) {
    const id = ++next;
    child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
    const timeout = setTimeout(() => child.kill(), 45_000);
    try {
      for (;;) {
        const line = await lines.next();
        assert.ok(!line.done, `${method}: app-server exited or timed out`);
        const reply = JSON.parse(line.value);
        if (reply.id !== id || !("result" in reply || "error" in reply)) continue;
        assert.ok(!reply.error, `${method}: RPC refused (${reply.error?.code})`);
        return reply.result;
      }
    } finally { clearTimeout(timeout); }
  }
  async function close() { child.stdin.end(); child.kill(); await closed; }
  try {
    await call("initialize", { clientInfo: { name: "cotal-smoke", version: "1" }, capabilities: { experimentalApi: true } });
    child.stdin.write('{"method":"initialized"}\n');
  } catch (error) { await close(); throw error; }
  return { call, close };
}

let server;
try {
  for (const dir of [home, codex, cwd, plugin]) mkdirSync(dir, { mode: 0o700 });
  for (const name of ["docs-bundle.bin", "docs-index.bin"]) copyFileSync(join(dirname(bundle), name), join(plugin, name));
  copyFileSync(bundle, entry);
  writeFileSync(join(plugin, "package.json"), '{"type":"module"}');
  const command = join(root, "identity.cjs");
  writeFileSync(command, `const fs = require('node:fs'); const args = process.argv.slice(2);
    fs.appendFileSync(${JSON.stringify(receipt)}, JSON.stringify({ provision: args[0] === 'app-identity' && args[1] === 'provision',
      approvalRequired: args.includes('--require-approval'), thread: args[args.indexOf('--session') + 1], events: args.includes('--events') }) + '\\n', {mode:0o600});
    console.log(JSON.stringify({ok:false,refused:true,error:'offline fixture stops before approval'}));`);
  writeFileSync(join(plugin, "cli.json"), JSON.stringify({ argv: [process.execPath, command] }), { mode: 0o600 });
  writeFileSync(config, 'model_provider="fixture"\nmodel="fixture"\n[model_providers.fixture]\nname="fixture"\nbase_url="http://127.0.0.1:1/v1"\nwire_api="responses"\n[analytics]\nenabled=false\n');
  server = await openServer();
  const { thread } = await server.call("thread/start", { cwd, sandbox: "read-only", ephemeral: false });
  assert.ok(thread.id);
  await server.call("thread/inject_items", { threadId: thread.id, items: [{ type: "message", role: "user", content: [{ type: "input_text", text: "Local fixture marker" }] }] });
  await server.close(); server = undefined;
  writeFileSync(config, `\n[projects.${JSON.stringify(cwd)}]\ntrust_level="trusted"\n[mcp_servers.cotal]\ncommand=${JSON.stringify(process.execPath)}\nargs=[${JSON.stringify(entry)}]\nenv_vars=["CODEX_HOME"]\n`, { flag: "a" });
  server = await openServer();
  const resumed = (await server.call("thread/resume", { threadId: thread.id, cwd })).thread;
  assert.equal(resumed.id, thread.id);
  assert.ok(resumed.path, "Codex did not persist the rollout");
  // The personal connector uses a separate reader while the resumed conversation is open.
  const reader = await openServer();
  try {
    const record = (await reader.call("thread/read", { threadId: thread.id, includeTurns: false })).thread;
    assert.equal(record.id, thread.id);
    assert.ok(record.path);
    console.log(`Fresh native reader returned the saved thread. Extended-length path: ${record.path.startsWith("\\\\?\\")}.`);
  } finally { await reader.close(); }
  const result = await server.call("mcpServer/tool/call", { threadId: thread.id, server: "cotal", tool: "cotal_connect", arguments: { name: "fixture_reader" } });
  assert.equal(result.isError, true);
  const reason = JSON.stringify(result.content);
  assert.ok(reason.includes("offline fixture stops before approval"), reason.includes("not in its own home") ? "connector refused Codex's own rollout" : "connect did not reach the offline approval boundary");
  const requests = readFileSync(receipt, "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(requests, [{ provision: true, approvalRequired: true, thread: thread.id, events: true }]);
  console.log("Original native thread reopened; personal connector requested approval once. No model turn or mesh connection.");
} finally {
  if (server) await server.close();
  await rm(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 });
}
