/** Bundled seat and command hooks against a loopback broker, without the Claude application. */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { isReachable, seedChannelRegistry, setupSpaceStreams } from "@cotal-ai/core";
import { AUTOMATIC_QUEUE_STALL_MS } from "@cotal-ai/connector-core";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, emitSentinel, freePort, killAndAwaitExit, teardownOnSignal } from "@cotal-ai/smoke-kit";

const dist = fileURLToPath(new URL("../dist/", import.meta.url));
const space = "claude_busy_inbox";
const waitOptions = { timeout: 5_000 };
const hookNotice = /Cotal inbox stalled: 1 message is waiting, oldest since .+\. Read with cotal_inbox\./;
const senderNotice = /inbound: 1 automatic queued, oldest since /;

async function eventually<T>(read: () => Promise<T>, matches: (value: T) => boolean, label: string): Promise<T> {
  const end = Date.now() + 10_000;
  do {
    const value = await read();
    if (matches(value)) return value;
    await delay(50);
  } while (Date.now() < end);
  throw new Error(`timed out waiting for ${label}`);
}

function seat(root: string, servers: string, name: string, clockOffset?: number) {
  const cwd = mkdtempSync(join(root, `${name}-`));
  const env: Record<string, string> = {
    HOME: cwd, TMPDIR: root, XDG_CONFIG_HOME: cwd, XDG_RUNTIME_DIR: cwd, COTAL_HOME: cwd,
    PATH: process.env.PATH ?? "", LANG: "C.UTF-8",
    COTAL_NAME: name, COTAL_SPACE: space, COTAL_SERVERS: servers, COTAL_WORKSPACE_ROOT: cwd,
    COTAL_CONTROL_SOCKET: join(cwd, "c.sock"), COTAL_CONTROL_KEY: randomBytes(32).toString("hex"),
    COTAL_CONTROL_VERSION: "1", COTAL_CHANNEL: "0",
    COTAL_SUBSCRIBE: "team", COTAL_ALLOW_SUBSCRIBE: "team", COTAL_ALLOW_PUBLISH: "team",
  };
  const clockMarker = join(cwd, "age-queue");
  const clock = clockOffset === undefined ? [] : ["--require", fileURLToPath(new URL("fixtures/inbox-clock.cjs", import.meta.url))];
  if (clockOffset !== undefined) {
    env.COTAL_SMOKE_CLOCK_MARKER = clockMarker;
    env.COTAL_SMOKE_CLOCK_OFFSET = String(clockOffset);
  }
  const client = new Client({ name: `busy-inbox-${name}`, version: "1" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [...clock, join(dist, "mcp.cjs")],
    cwd, env, stderr: "pipe",
  });
  transport.stderr?.pipe(process.stderr, { end: false });

  async function tool(name: string, args: Record<string, unknown> = {}): Promise<string[]> {
    const result = await client.callTool({ name, arguments: args }, undefined, waitOptions);
    assert.ok(!result.isError, `${name} failed: ${JSON.stringify(result.content)}`);
    assert.ok(Array.isArray(result.content));
    return result.content.flatMap((block: { type: string; text?: string }) => block.type === "text" && block.text ? [block.text] : []);
  }
  async function status(): Promise<{ state: string; automaticCount: number; transportConnected: boolean }> {
    return JSON.parse((await tool("cotal_connection_status"))[0]!);
  }
  function hook(event: string, extra: object = {}): string {
    const child = spawnSync(process.execPath, [join(dist, "hook.cjs")], {
      cwd, env, timeout: 5_000, encoding: "utf8",
      input: JSON.stringify({ hook_event_name: event, session_id: `test-${name}`, cwd, ...extra }),
    });
    if (child.error) throw child.error;
    assert.equal(child.status, 0, `${event}: ${child.stderr}`);
    const output = JSON.parse(child.stdout).hookSpecificOutput;
    if (output) assert.equal(output.hookEventName, event);
    return output?.additionalContext ?? "";
  }
  return { connect: () => client.connect(transport, waitOptions), close: () => client.close(), hook, tool, status,
    ageQueue: () => writeFileSync(clockMarker, ""), restoreClock: () => unlinkSync(clockMarker) };
}

type Seat = ReturnType<typeof seat>;

async function recovery(sender: Seat, receiver: Seat): Promise<void> {
  receiver.hook("SessionStart");
  receiver.hook("UserPromptSubmit");
  await sender.tool("cotal_send", { channel: "team", text: "ambient-control" });
  await sender.tool("cotal_dm", { to: "receiver", text: "busy-delivery-control" });
  await sender.tool("cotal_send", { channel: "team", text: "mention-delivery-control", mentions: ["receiver"] });
  await eventually(receiver.status, (s) => s.automaticCount === 3, "directed and ambient traffic in receiver queue");
  assert.doesNotMatch(receiver.hook("PreToolUse", { tool_name: "Read" }), /busy-delivery-control|Cotal inbox stalled/);
  assert.doesNotMatch(receiver.hook("PostToolBatch", { agent_id: "child", tool_calls: [] }), /busy-delivery-control/);
  assert.equal((await receiver.status()).automaticCount, 3);
  const reply = receiver.hook("PostToolBatch", { tool_calls: [] });
  assert.match(reply, /busy-delivery-control/, "a main tool batch must recover without another prompt");
  assert.match(reply, /mention-delivery-control/);
  assert.doesNotMatch(reply, /ambient-control/);
  await eventually(receiver.status, (s) => s.automaticCount === 1, "confirmed batch commits directed traffic only");
  const prompt = receiver.hook("UserPromptSubmit");
  assert.match(prompt, /ambient-control/);
  assert.doesNotMatch(prompt, /busy-delivery-control|mention-delivery-control/);
}

async function notices(sender: Seat, receiver: Seat): Promise<void> {
  receiver.hook("SessionStart");
  receiver.hook("UserPromptSubmit");
  await receiver.tool("cotal_status", { activity: "keeping existing activity" });
  const body = `oversize-inbox-control ${"x".repeat(10_000)}`;
  await sender.tool("cotal_dm", { to: "stalled_receiver", text: body });
  await eventually(receiver.status, (s) => s.automaticCount === 1, "oversized message buffered");
  receiver.ageQueue();
  const stalled = await eventually(receiver.status, (s) => s.state === "stalled", "stalled inbox on a live transport");
  assert.equal(stalled.transportConnected, true);
  assert.equal(stalled.automaticCount, 1);
  const row = async () => (await sender.tool("cotal_roster"))[0]!.split("\n").find((line) => line.includes("stalled_receiver")) ?? "";
  const roster = await eventually(row, (line) => senderNotice.test(line), "sender roster queue notice before a receiver hook");
  assert.match(roster, /working/);
  assert.match(roster, /keeping existing activity/);
  assert.doesNotMatch(roster, /oversize-inbox-control/);
  const [answer, notice] = await receiver.tool("cotal_roster");
  assert.match(answer!, /Present in/);
  assert.match(notice ?? "", hookNotice, "an MCP tool carries the notice without any intervening hook");
  assert.equal((await receiver.status()).automaticCount, 1);
  assert.equal(receiver.hook("PreToolUse", { agent_id: "child", tool_name: "Read" }), "");
  for (const event of ["PreToolUse", "PostToolBatch", "UserPromptSubmit"]) {
    const context = receiver.hook(event, { tool_name: "Read", tool_calls: [] });
    assert.match(context, hookNotice, event);
    assert.doesNotMatch(context, /oversize-inbox-control/);
  }
  assert.equal((await receiver.status()).automaticCount, 1, "notice frames acknowledge nothing");
  assert.match((await receiver.tool("cotal_inbox"))[0]!, /oversize-inbox-control/);
  const ready = await receiver.status();
  assert.equal(ready.state, "ready");
  assert.equal(ready.automaticCount, 0);
  assert.equal((await receiver.tool("cotal_roster")).length, 1, "tool notice has cleared too");
  const cleared = await eventually(row, (line) => !senderNotice.test(line) && line.includes("keeping existing activity"), "roster notice clears without erasing activity");
  assert.match(cleared, /working/);
  receiver.restoreClock();
}

const root = mkdtempSync(join(tmpdir(), "cbi-"));
const brokerRoot = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const port = await freePort();
const servers = `nats://127.0.0.1:${port}`;
const brokerHome = join(brokerRoot, "home");
mkdirSync(brokerHome, { mode: 0o700 });
const broker = spawn("nats-server", ["-js", "-a", "127.0.0.1", "-p", String(port), "-sd", join(brokerRoot, "js")], {
  env: { HOME: brokerHome, PATH: process.env.PATH, LANG: "C.UTF-8", TMPDIR: brokerRoot }, stdio: "ignore",
});
const release = teardownOnSignal(broker, brokerRoot);
const sender = seat(root, servers, "sender");
const receiver = seat(root, servers, "receiver");
const stalled = seat(root, servers, "stalled_receiver", AUTOMATIC_QUEUE_STALL_MS + 1_000);
try {
  await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 100 });
  await setupSpaceStreams({ servers, space });
  await seedChannelRegistry({ servers, space, file: { defaults: { replay: false }, channels: { team: { replay: false } } } });
  for (const peer of [sender, receiver, stalled]) {
    await peer.connect();
    await eventually(peer.status, (s) => s.state === "ready", "seat ready");
  }
  await recovery(sender, receiver);
  await notices(sender, stalled);
} finally {
  const closed = await Promise.allSettled([sender.close(), receiver.close(), stalled.close()]);
  try {
    await killAndAwaitExit(broker);
    release();
    rmSync(brokerRoot, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  } finally {
    assert.deepEqual(closed.filter((result) => result.status === "rejected"), [], "seat teardown failed");
  }
}
emitSentinel({ passed: 2, failed: 0 });
