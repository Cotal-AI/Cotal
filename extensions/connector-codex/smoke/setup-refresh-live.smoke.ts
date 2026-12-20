/**
 * LIVE counterpart to the Codex setup refresh smoke (`setup-refresh.smoke.ts`, broker-free, runs
 * in the package's own `test` script). This is the one check that needs a real mesh: a personal
 * server from the previous plugin version retires its own app identity after a refresh, proved
 * through a real broker, a real `cotal meshes add` and a real `cotal_connect`/`cotal_disconnect`
 * MCP round trip.
 *
 * Spins an isolated nats-server process; kills only its own PID, never pkill.
 * Needs `nats-server` on PATH and `bin/dist/cotal.js` (run `pnpm build` first).
 * Run: pnpm smoke:codex-setup-refresh:live
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isReachable, setupSpaceStreams } from "@cotal-ai/core";
import { awaitBrokerReady, freePort, killAndAwaitExit, SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "cotal-codex-refresh-live-")));
const keys = ["HOME", "USERPROFILE", "CODEX_HOME", "COTAL_HOME", "PATH"] as const;
const before = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
// The spawned broker needs the ORIGINAL PATH: the suite overrides process.env.PATH below to an
// empty-bin dir so `codexSetupProvider` resolves only the fake `codex` this suite writes there.
const brokerEnv = Object.assign(
  Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))),
  { PATH: before.PATH },
);
const BUILT_CLI = fileURLToPath(new URL("../../../bin/dist/cotal.js", import.meta.url));
const bin = join(ROOT, "empty-bin");
mkdirSync(bin);
process.env.PATH = bin;
let passed = 0;
let failed = 0;

const fixture = (name: string) => {
  const root = join(ROOT, name);
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.COTAL_HOME = join(root, "cotal");
  delete process.env.CODEX_HOME;
  return { root, home, codex: join(home, ".codex") };
};
const cache = (home: string) => join(home, "plugins", "cache", "cotal-mesh", "cotal");
const check = async (name: string, run: () => Promise<void>) => {
  try { await run(); passed++; console.log(`  ✓ ${name}`); }
  catch (error) { failed++; console.error(`  ✗ ${name}: ${(error as Error).message}`); }
};

async function checkRunningPersonalServer(root: string, cache: string, refresh: () => string | Promise<string>): Promise<void> {
  const [version] = readdirSync(cache);
  const recordRoot = join(process.env.COTAL_HOME!, "app-identities");
  const space = "codex-refresh";
  const port = await freePort();
  const servers = `nats://127.0.0.1:${port}`;
  const store = mkdtempSync(join(root, SMOKE_BROKER_TOKEN));
  const broker = spawn("nats-server", ["-js", "-a", "127.0.0.1", "-p", String(port), "-sd", store], {
    stdio: "ignore", env: brokerEnv,
  });
  const unregister = teardownOnSignal(broker, store);
  const impersonator = join(root, "codex");
  copyFileSync(process.execPath, impersonator);
  chmodSync(impersonator, 0o755);
  const project = join(root, "project");
  mkdirSync(join(project, ".cotal/agents"), { recursive: true });
  writeFileSync(join(project, ".cotal/agents/default.md"), "---\nname: default\nrole: default\nsubscribe: [general]\n---\n\nA personal conversation.\n");
  const appServer = join(root, "app-server.cjs");
  writeFileSync(appServer, `
const { createInterface } = require('node:readline');
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  const result = method === 'thread/read' ? { thread: { id: params.threadId, cwd: ${JSON.stringify(project)} } }
    : method === 'thread/queue/list' ? { data: [] } : {};
  console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
});`);
  // The fake Codex image is Node. Give it an absolute script and record the plugin server's cwd.
  const observedCwd = join(root, "server-cwd");
  const preload = join(root, "queue-fixture.mjs");
  writeFileSync(preload, `
import cp from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const spawn = cp.spawn;
cp.spawn = (bin, args, options) => {
  if (bin === ${JSON.stringify(impersonator)} && args[0] === 'app-server') {
    writeFileSync(${JSON.stringify(observedCwd)}, process.cwd());
    return spawn(bin, [${JSON.stringify(appServer)}], options);
  }
  return spawn(bin, args, options);
};
syncBuiltinESMExports();`);
  const relay = join(root, "relay.cjs");
  writeFileSync(relay, `
const { spawn } = require('node:child_process');
const child = spawn(${JSON.stringify(process.execPath)}, ['--import', ${JSON.stringify(preload)}, './dist/personal.js'], { cwd: process.argv[2], stdio: ['pipe', 'inherit', 'inherit'] });
process.stdin.pipe(child.stdin);
child.on('exit', (code) => process.exit(code ?? 1));`);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key, value]) => value !== undefined && !key.startsWith("COTAL_"))) as Record<string, string>;
  Object.assign(env, { COTAL_HOME: process.env.COTAL_HOME!, COTAL_SKIP_CONNECTOR_SEED: "1", COTAL_NO_UPDATE_CHECK: "1" });
  const personal = new Client({ name: "codex-refresh-smoke", version: "1" });
  const transport = new StdioClientTransport({ command: impersonator, args: [relay, join(cache, version!)], cwd: root, env });
  const records = () => readdirSync(recordRoot).filter((entry) => entry.startsWith("cotal-app-identity-"));
  const call = async (name: string, args: Record<string, string>) => {
    const result = await personal.callTool({ name, arguments: args, _meta: { threadId: "refresh-thread" } }, undefined, { timeout: 45_000 });
    const output = JSON.stringify(result.content);
    assert.ok(!result.isError, `${name}: ${output}`);
    return output;
  };
  try {
    await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 100 });
    await setupSpaceStreams({ servers, space });
    const add = spawnSync(process.execPath, [BUILT_CLI, "meshes", "add", space, "--mode", "open", "--server", servers, "--root", project], {
      cwd: project, env, encoding: "utf8", timeout: 20_000,
    });
    assert.equal(add.status, 0, `${add.error ?? ""}\n${add.stdout}\n${add.stderr}`);
    await personal.connect(transport, { timeout: 10_000 });
    const connected = await call("cotal_connect", { name: "codex-refresh", space });
    const id = /connection_id: ([\w-]+)/.exec(connected)?.[1];
    assert.ok(id, connected);
    assert.equal(records().length, 1);
    const report = await refresh();
    const upgraded = readdirSync(cache);
    assert.equal(upgraded.length, 1, report);
    assert.notEqual(upgraded[0], version, report);
    const disconnected = await call("cotal_disconnect", { connection_id: id });
    assert.ok(disconnected.includes(`Disconnected ${id}.`), disconnected);
    assert.deepEqual(records(), [], "disconnect removes the original identity record");
    assert.equal(readFileSync(observedCwd, "utf8"), process.env.CODEX_HOME, "the personal server uses the Codex home after startup");
    const reconnected = await call("cotal_connect", { name: "codex-refresh", space });
    const next = /connection_id: ([\w-]+)/.exec(reconnected)?.[1];
    assert.ok(next, reconnected);
    const docs = await call("cotal_docs", { connection_id: next, query: "Codex" });
    assert.match(docs, /top matches for/, docs);
    await call("cotal_disconnect", { connection_id: next });
  } finally {
    await personal.close();
    await killAndAwaitExit(broker);
    unregister();
  }
}

try {
  assert.ok(statSync(BUILT_CLI, { throwIfNoEntry: false })?.isFile(),
    "The Codex setup refresh live smoke needs bin/dist/cotal.js. Run `pnpm build` first.");
  const nats = spawnSync("nats-server", ["--version"], { env: brokerEnv, encoding: "utf8", timeout: 10_000 });
  assert.equal(nats.status, 0, `The live Codex setup refresh smoke needs nats-server on PATH: ${nats.error ?? nats.stderr}`);
  const { codexSetupProvider } = await import("../src/setup.js");
  const fake = fileURLToPath(new URL("./fake-codex.mjs", import.meta.url));

  await check("a personal server from the previous plugin version retires its identity after refresh", async () => {
    const f = fixture("running-personal");
    process.env.CODEX_HOME = f.codex;
    mkdirSync(f.codex);
    writeFileSync(join(bin, "codex"), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fake)} "$@"\n`, { mode: 0o755 });
    try {
      await codexSetupProvider.connector!.run({ cotal: [process.execPath, BUILT_CLI] });
      await checkRunningPersonalServer(f.root, cache(f.codex), () =>
        codexSetupProvider.refresh!.run({ cotal: [process.execPath, "--no-warnings", BUILT_CLI] }));
    } finally {
      rmSync(join(bin, "codex"));
    }
  });
} finally {
  for (const key of keys) {
    if (before[key] === undefined) delete process.env[key];
    else process.env[key] = before[key];
  }
  rmSync(ROOT, { recursive: true, force: true });
}
console.log(`codex setup refresh live smoke: ${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
