/**
 * Codex's two event planes, the managed host's rollout binding and the personal conversation's
 * stream, reach the mesh through `MeshAgent.eventPlane` and never through `agent.ep`. The agent here
 * is a real MeshAgent that never connects: its owner reads a recording broker instead of the endpoint,
 * and its `ep` throws on any read, so a plane that still reaches for the endpoint fails to start
 * instead of publishing.
 *
 * No broker process is needed.
 *
 * Run: pnpm smoke:codex-event-plane-port
 */
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Part } from "@cotal-ai/core";
import { JsonlFileSource, MeshAgent, type AgentConfig, type AguiEvent } from "@cotal-ai/connector-core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { codexEventBindings } from "../src/codex-events.js";
import { startCodexPersonalEvents } from "../src/personal-events.js";

const { check, finish } = createSuite();
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The mesh instrument: a single-replica subject that records every frame. */
class Broker {
  principal = { owner: "local", actor: "planeport" };
  actorIsEphemeral = false;
  maxPayload = 1 << 20;
  seq = 0;
  events: AguiEvent[] = [];
  async assertExpectationSemantics(): Promise<void> {}
  encodedSize(o: unknown): number {
    return Buffer.byteLength(JSON.stringify(o)) + 64;
  }
  async multicastExpecting(o: { parts: Part[]; expectedLastSubjectSeq: number }) {
    if (o.expectedLastSubjectSeq !== this.seq) throw new Error(`expectation ${o.expectedLastSubjectSeq} is not the tip ${this.seq}`);
    this.seq++;
    for (const p of o.parts) this.events.push(...((p as unknown as { events?: AguiEvent[] }).events ?? []));
    return { ack: { seq: this.seq, duplicate: false } };
  }
}

const roots: string[] = [];
const THREAD = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const ts = "2026-08-18T15:00:00.000Z";
const turn = [
  { timestamp: ts, type: "event_msg", payload: { type: "task_started", turn_id: "t1" } },
  { timestamp: ts, type: "response_item", payload: { type: "message", role: "assistant", phase: "final", id: "m1", content: [{ type: "output_text", text: "hello" }] } },
  { timestamp: ts, type: "event_msg", payload: { type: "task_complete", turn_id: "t1", error: null } },
].map((r) => JSON.stringify(r) + "\n").join("");

async function rig(id: string): Promise<{ agent: MeshAgent; broker: Broker; config: AgentConfig; rollout: string; start: string }> {
  const root = mkdtempSync(join(tmpdir(), "codex-plane-port-"));
  roots.push(root);
  process.env.COTAL_WORKSPACE_ROOT = root;
  const config: AgentConfig = {
    space: "planeport", name: "Seat", role: "generalist", servers: "nats://127.0.0.1:1", kind: "agent", tls: false,
    subscribe: [], allowSubscribe: [], allowPublish: [], id, connector: "codex", eventPayloadsWithheld: true,
  };
  const broker = new Broker();
  const agent = new MeshAgent(config);
  agent.on("error", () => {});
  const inside = agent as unknown as { owner: { endpoint: () => unknown }; _connected: boolean; _transportConnected: boolean };
  inside.owner.endpoint = () => broker;
  inside._connected = true;
  inside._transportConnected = true;
  Object.defineProperty(agent, "ep", { get: () => { throw new Error("adapter read agent.ep"); } });
  const rollout = join(root, `rollout-2026-08-18T15-00-00-${THREAD}.jsonl`);
  writeFileSync(rollout, "");
  return { agent, broker, config, rollout, start: await new JsonlFileSource(rollout).end() };
}

async function until(read: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (!read()) {
    if (Date.now() > deadline) return false;
    await sleep(25);
  }
  return true;
}

const published = (broker: Broker): string[] => broker.events.map((e) => String(e.type));

try {
  console.log("[1] the managed host's rollout binding publishes through eventPlane");
  {
    const { agent, broker, config, rollout, start } = await rig("seat_managed");
    const logs: string[] = [];
    const bind = codexEventBindings(agent, config as Parameters<typeof codexEventBindings>[1], { log: (m) => logs.push(m), meshReadyTimeoutMs: 1_000 });
    const binding = bind(rollout, start);
    appendFileSync(rollout, turn);
    binding.holder.adopt(rollout);
    binding.holder.flush(rollout);
    await binding.holder.settled();
    await until(() => published(broker).includes("TEXT_MESSAGE_CONTENT"), 3_000);
    const types = published(broker);
    check("1a its run and answer reach the recording broker", types.includes("RUN_STARTED") && types.includes("TEXT_MESSAGE_CONTENT"), { types, logs });
    await binding.holder.close().catch(() => {});
  }

  console.log("[2] the personal conversation's stream publishes through eventPlane");
  {
    const { agent, broker, config, rollout, start } = await rig("seat_personal");
    const events = startCodexPersonalEvents(agent, config, process.env, THREAD, rollout, start);
    appendFileSync(rollout, turn);
    await until(() => published(broker).includes("TEXT_MESSAGE_CONTENT"), 3_000);
    const types = published(broker);
    check("2a its run and answer reach the recording broker", types.includes("RUN_STARTED") && types.includes("TEXT_MESSAGE_CONTENT"), types);
    await events.stop().catch(() => {});
  }
} catch (e) {
  check(`scenario threw: ${(e as Error).stack ?? (e as Error).message}`, false);
} finally {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
  finish();
  process.exit();
}
