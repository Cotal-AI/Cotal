import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExactDrainResult, InboxItem, InboxScope, MeshAgent } from "@cotal-ai/connector-core";
import { skipSuite } from "@cotal-ai/smoke-kit";
import { startBridgeServer } from "../src/bridge.js";
import { bridgeKey, openBridge } from "./bridge-open.js";

if (process.platform === "win32") skipSuite("the Hermes connector is Unix-only");

const dir = mkdtempSync(join(tmpdir(), "cotal-hermes-quiet-"));
const socketPath = join(dir, "bridge.sock");

class FakeAgent extends EventEmitter {
  attention = "open" as const;
  items: InboxItem[] = [
    { id: "quiet", recvKey: "quiet", ts: 1, fromId: "q", fromName: "Quiet", kind: "channel", channel: "quiet", mentionsMe: false, historical: false, text: "quiet body" },
    { id: "dm", recvKey: "dm", ts: 2, fromId: "d", fromName: "Direct", kind: "dm", mentionsMe: false, historical: false, text: "dm body" },
  ];
  pullOnly = new Set(["quiet"]);
  // cotal_inbox names these channels in its reply. No earlier post failed to load here.
  readonly earlierPostsUnread: MeshAgent["earlierPostsUnread"] = new Set();

  peekInbox(scope: InboxScope = "all"): InboxItem[] {
    return this.items.filter((item) => scope === "all" || (scope === "pull-only") === this.pullOnly.has(item.id));
  }

  // No role request is held here, so pending and preview both show the buffered items.
  inboxPending(scope: InboxScope = "all"): InboxItem[] {
    return this.peekInbox(scope);
  }

  inboxPreview(scope: InboxScope = "all"): InboxItem[] {
    return this.peekInbox(scope);
  }

  async takeChosen(scope: InboxScope, choose: (preview: InboxItem[]) => readonly InboxItem[]): Promise<InboxItem[]> {
    const live = new Set(this.peekInbox(scope).map((item) => item.recvKey));
    return choose(this.peekInbox(scope)).filter((item) => live.has(item.recvKey));
  }

  notePeeked(): void {}

  inboxKeys(scope: InboxScope = "all"): string[] {
    return this.peekInbox(scope).map((item) => item.recvKey);
  }

  heldTakes(): { count: number } {
    return { count: 0 };
  }

  drainInbox(_limit?: number, scope: InboxScope = "all"): InboxItem[] {
    const selected = this.peekInbox(scope);
    return this.remove(selected.map((item) => item.id)).items;
  }

  drainInboxDeliveries(ids: readonly string[]): ExactDrainResult {
    return this.remove(ids);
  }

  inboxCount(scope: InboxScope = "all"): number {
    return this.peekInbox(scope).length;
  }

  recallAmbient(): Promise<{ items: InboxItem[]; droppedChannels: string[] }> {
    return Promise.resolve({ items: [], droppedChannels: [] });
  }

  answersQuestion(): boolean {
    return false;
  }

  withCorrelation<T>(_correlation: unknown, fn: () => T): T {
    return fn();
  }

  private remove(keys: readonly string[]): ExactDrainResult {
    // Keys are receive keys now (the bridge addresses deliveries by InboxItem.recvKey, #624).
    const wanted = new Set(keys);
    const items = this.items.filter((item) => wanted.has(item.recvKey));
    this.items = this.items.filter((item) => !wanted.has(item.recvKey));
    const present = new Set(items.map((item) => item.recvKey));
    return { items, missingKeys: [...wanted].filter((key) => !present.has(key)) };
  }
}

const config = {
  space: "hermes-quiet",
  name: "Hermes",
  id: "hermes",
  servers: "nats://127.0.0.1:1",
  subscribe: ["quiet"],
  allowSubscribe: ["quiet"],
  allowPublish: ["quiet"],
  kind: "agent" as const,
  tls: false,
};

const agent = new FakeAgent();
const TOKEN = "quiet-bridge-token";
let subscriptions = 0;
const clarifyFrames: Record<string, unknown>[] = [];
const bridge = startBridgeServer(agent as unknown as MeshAgent, config, socketPath, bridgeKey(socketPath, TOKEN), {
  onSubscribe: () => { subscriptions++; },
  onClarify: (frame) => void clarifyFrames.push(frame),
});

try {
  for (let i = 0; i < 50; i++) {
    try {
      const probe = connect(socketPath);
      await once(probe, "connect");
      probe.destroy();
      break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  const client = connect(socketPath);
  await once(client, "connect");
  client.setEncoding("utf8");
  const frames: Record<string, unknown>[] = [];
  let buffer = "";
  client.on("data", (chunk) => {
    buffer += chunk;
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      frames.push(JSON.parse(buffer.slice(0, newline)) as Record<string, unknown>);
      buffer = buffer.slice(newline + 1);
    }
  });
  const waitFrame = async (predicate: (frame: Record<string, unknown>) => boolean): Promise<Record<string, unknown>> => {
    for (let i = 0; i < 100; i++) {
      const frame = frames.find(predicate);
      if (frame) return frame;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`timed out waiting for bridge frame: ${JSON.stringify(frames)}`);
  };

  // ---- a tokenless subscribe is dropped ----
  {
    const raw = connect(socketPath);
    await once(raw, "connect");
    raw.write(JSON.stringify({ t: "subscribe" }) + "\n");
    await once(raw, "close");
  }

  assert.equal(subscriptions, 0, "unauthenticated sockets must not mark the gateway ready");
  await openBridge(client, TOKEN);
  const incoming = await waitFrame((frame) => frame.t === "incoming");
  assert.equal(subscriptions, 1, "authenticated gateway subscription marks readiness");
  assert.equal((incoming.msg as { id?: string }).id, "dm", "older quiet ambient must not block or join automatic Hermes delivery");

  client.write(JSON.stringify({ t: "tool", id: "peek", name: "cotal_inbox", args: { peek: true } }) + "\n");
  const peeked = await waitFrame((frame) => frame.t === "tool_result" && frame.id === "peek");
  assert.equal(peeked.ok, true, `inbox peek failed: ${String(peeked.error)}`);
  assert.match(String(peeked.text), /quiet body[\s\S]*dm body|dm body[\s\S]*quiet body/, "a peek must show the queued automatic message too");
  assert.deepEqual(agent.items.map((item) => item.id), ["quiet", "dm"], "a peek must clear nothing");

  client.write(JSON.stringify({ t: "tool", id: "pull", name: "cotal_inbox", args: {} }) + "\n");
  const tool = await waitFrame((frame) => frame.t === "tool_result" && frame.id === "pull");
  assert.match(String(tool.text), /quiet body/, "cotal_inbox must destructively surface quiet ambient");
  assert.deepEqual(agent.items.map((item) => item.id), ["dm"], "the pull must leave connector-managed automatic traffic untouched");

  client.write(JSON.stringify({ t: "tool", id: "queued", name: "cotal_inbox", args: {} }) + "\n");
  assert.match(String((await waitFrame((frame) => frame.t === "tool_result" && frame.id === "queued")).text), /1 connector-managed automatic message is still queued; peek to read it now/, "an empty pull must name the queued message and the peek that this host offers");

  client.write(JSON.stringify({ t: "delivered", recvKey: "dm" }) + "\n");
  for (let i = 0; i < 50 && agent.items.length; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(agent.items.length, 0, "Hermes completion must exact-ack the delivered DM");

  client.write(JSON.stringify({ t: "clarify", id: "q1", session: "s", question: "Which?", choices: [], multiple: false, timeoutMs: 1000 }) + "\n");
  client.write(JSON.stringify({ t: "clarify_end", id: "q1", resolved: false }) + "\n");
  for (let i = 0; i < 50 && clarifyFrames.length < 2; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(clarifyFrames.map((frame) => frame.t), ["clarify", "clarify_end"], "the adapter's clarify frames must reach the sidecar's question handler");
  assert.equal(bridge.answerPrompt({ t: "clarify_answer", id: "q1", response: "soon" }), true, "an answer goes to the subscribed adapter");
  assert.deepEqual(await waitFrame((frame) => frame.t === "clarify_answer"), { t: "clarify_answer", id: "q1", response: "soon" }, "the adapter must get the owner's answer as sent");
  client.destroy();
  console.log("✓ hermes quiet bridge: pull-only traffic is isolated from automatic delivery, and a peek shows both");
  console.log("✓ hermes bridge: clarify frames reach the question handler and its answers reach the adapter");
} finally {
  bridge.close();
  rmSync(dir, { recursive: true, force: true });
}
