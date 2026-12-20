/**
 * Every shipped host that can open a gateway connection holding a role hands the gateway one that is
 * already `taskConsume: "on-demand"`: `cotal mcp` (the real command, through the real identity CLI),
 * the Claude Code app host, the Codex personal host and the OpenCode personal host. Each connects through
 * the gateway tools on an open mesh, is never refused, reads its inbox, and holds no copy of a request
 * that waits on its role: the request stays on the queue, unacked.
 *
 * The three native hosts run their real code over a scripted identity CLI that prints what the real one
 * prints for an open mesh; `cotal mcp` runs the shipped CLI.
 *
 * Run: pnpm smoke:role-hosts-on-demand   (needs nats-server on PATH)
 */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { connect } from "@nats-io/transport-node";
import { jetstreamManager } from "@nats-io/jetstream";
import { SMOKE_BROKER_TOKEN, createSuite, freePort, killAndAwaitExit, teardownOnSignal } from "@cotal-ai/smoke-kit";

const { check, finish } = createSuite();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const scratch = mkdtempSync(join(tmpdir(), "cotal-role-hosts-"));
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
for (const [key, folder] of Object.entries({ HOME: "home", XDG_CONFIG_HOME: "config", XDG_RUNTIME_DIR: "run", COTAL_HOME: "cotal" })) {
  process.env[key] = join(scratch, folder);
  mkdirSync(process.env[key]!, { recursive: true, mode: 0o700 });
}
Object.assign(process.env, { COTAL_TELEMETRY: "off", NO_COLOR: "1" });
// The shipped CLI re-executes itself from its own entry, so this process presents that entry.
process.argv[1] = resolve(import.meta.dirname, "../cotal.ts");

const { CotalEndpoint, setupSpaceStreams, taskDurable, taskStream } = await import("@cotal-ai/core");
const { recordMesh } = await import("@cotal-ai/workspace");
const { registerCotalGatewayTools } = await import("@cotal-ai/connector-core");
const { createMcpHost } = await import("../mcp-host.js");
const { createAppHost } = await import("../../extensions/connector-claude-code/src/app-host.js");
const { createCodexPersonalHost } = await import("../../extensions/connector-codex/src/personal-host.js");
const { createOpenCodePersonalHost } = await import("../../extensions/connector-opencode/src/personal2.js");

const space = `rhs${process.pid}`;
const port = await freePort();
const servers = `nats://127.0.0.1:${port}`;
const store = mkdtempSync(join(scratch, SMOKE_BROKER_TOKEN));
const broker = spawn("nats-server", ["-js", "-a", "127.0.0.1", "-p", String(port), "-sd", store], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(broker, store);
const stops: Array<() => Promise<unknown>> = [];

/** What the real identity CLI prints for a conversation on an open mesh with this role. */
const cliFixture = (role: string): string => {
  const cli = join(scratch, `identity-${role}.cjs`);
  writeFileSync(cli, `
const args = process.argv.slice(2);
if (args[1] === 'retire') { console.log(JSON.stringify({ ok: true })); return; }
const name = args[args.indexOf('--name') + 1];
console.log(JSON.stringify({ ok: true, env: { COTAL_SPACE: ${JSON.stringify(space)}, COTAL_SERVERS: ${JSON.stringify(servers)}, COTAL_NAME: name, COTAL_ROLE: ${JSON.stringify(role)}, COTAL_TLS: '0' }, retire: { dir: ${JSON.stringify(scratch)} } }));
`);
  return cli;
};

const text = (r: Awaited<ReturnType<Client["callTool"]>>): string => (r.content as { text?: string }[]).map((c) => c.text ?? "").join("\n");

async function drive(label: string, role: string, host: Parameters<typeof registerCotalGatewayTools>[1], meta: Record<string, unknown>, asker: InstanceType<typeof CotalEndpoint>, jsm: Awaited<ReturnType<typeof jetstreamManager>>): Promise<void> {
  const server = new McpServer({ name: label, version: "0" });
  registerCotalGatewayTools(server, host, "smoke", { selection: true, space: true, approvalResume: true });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "smoke", version: "0" });
  await server.connect(serverSide);
  await client.connect(clientSide);
  stops.push(() => client.close());
  const call = async (name: string, args: Record<string, unknown>) => text(await client.callTool({ name, arguments: args, _meta: meta }));
  const connected = await call("cotal_connect", { name: `rh_${label}` });
  const id = /connection_id: (\S+)/.exec(connected)?.[1];
  check(`${label}: cotal_connect opens a connection holding @${role}, not refused for taskConsume`, id !== undefined && !connected.includes("taskConsume"), connected.slice(0, 200));
  if (id === undefined) return;
  await asker.anycast(role, `${label} request`);
  await sleep(2_000);
  const info = await jsm.consumers.info(taskStream(space), taskDurable(role));
  check(`${label}: the connection holds no copy of a request on its role: it waits on the queue, unacked by anyone`, info.num_pending === 1 && info.num_ack_pending === 0, { pending: info.num_pending, ackPending: info.num_ack_pending });
  const peek = await call("cotal_inbox", { connection_id: id, peek: true });
  check(`${label}: a read through the gateway is served, says one request waits, and is not refused`, peek.includes("1 request") && !peek.includes("taskConsume"), peek.slice(0, 200));
  const bye = await call("cotal_disconnect", { connection_id: id });
  check(`${label}: cotal_disconnect disconnects it`, bye.startsWith("Disconnected"), bye.slice(0, 200));
}

try {
  for (let attempt = 0; attempt < 50; attempt++) {
    try { (await connect({ servers })).close(); break; } catch { await sleep(200); }
  }
  await setupSpaceStreams({ servers, space });
  const asker = new CotalEndpoint({ space, servers, card: { name: "asker", kind: "endpoint" }, consume: false, registerPresence: false, watchPresence: false });
  asker.on("error", () => {});
  await asker.start();
  stops.push(() => asker.stop());
  const nc = await connect({ servers });
  stops.push(() => nc.close());
  const jsm = await jetstreamManager(nc);

  const root = join(scratch, "project");
  mkdirSync(join(root, ".cotal", "agents"), { recursive: true });
  writeFileSync(join(root, ".cotal", "agents", "default.md"), "---\nname: default\nrole: rh_mcp\nsubscribe: []\nallowSubscribe: []\nallowPublish: []\ncapabilities: []\n---\n\nA local conversation.\n");
  recordMesh({ space, server: servers, root, mode: "open", origin: "manual", ts: new Date().toISOString() });
  process.chdir(root);
  const mcp = createMcpHost(space);
  stops.push(() => mcp.closeAll());
  await drive("mcp", "rh_mcp", mcp, {}, asker, jsm);

  const claude = createAppHost({ cotal: () => [process.execPath, cliFixture("rh_claude")], cwd: scratch, env: {} });
  stops.push(() => claude.closeAll());
  await drive("claude", "rh_claude", claude, {}, asker, jsm);

  const codex = createCodexPersonalHost({ cotal: () => [process.execPath, cliFixture("rh_codex")], env: {}, thread: async (id) => ({ id, cwd: scratch }) });
  stops.push(() => codex.closeAll());
  await drive("codex", "rh_codex", codex, { threadId: "thread_rh" }, asker, jsm);

  const opencode = createOpenCodePersonalHost({
    cotal: () => [process.execPath, cliFixture("rh_opencode")], env: {},
    session: { async get({ sessionID }) { return { id: sessionID, location: { directory: scratch } }; }, async prompt() { return {}; }, async context() { return []; } },
  });
  stops.push(() => opencode.closeAll());
  await drive("opencode", "rh_opencode", opencode, { sessionID: "ses_rh" }, asker, jsm);
} catch (e) {
  check(`scenario threw: ${(e as Error).stack ?? (e as Error).message}`, false);
} finally {
  for (const stop of stops.reverse()) { try { await stop(); } catch { /* ignore */ } }
  await killAndAwaitExit(broker);
  releaseBroker();
  rmSync(scratch, { recursive: true, force: true });
  finish();
}
