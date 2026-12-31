/**
 * Pi's event plane reaches the mesh through `MeshAgent.eventPlane` and never through `agent.ep`. The
 * agent here is a real MeshAgent that never connects: its owner reads a recording broker instead of
 * the endpoint, and its `ep` throws on any read, so a plane that still reaches for the endpoint fails
 * to start instead of publishing.
 *
 * No broker process and no Pi are needed.
 *
 * Run: pnpm smoke:pi-event-plane-port
 */
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Part } from "@cotal-ai/core";
import { MeshAgent, type AgentConfig, type AguiEvent } from "@cotal-ai/connector-core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { PiEvents } from "../src/events.js";

const { check, finish } = createSuite();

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

const T = 1_795_500_000_000;
const root = mkdtempSync(join(tmpdir(), "pi-plane-port-"));
process.env.COTAL_WORKSPACE_ROOT = root;

try {
  console.log("[1] the Pi plane publishes its first run through eventPlane");
  const config: AgentConfig = {
    space: "plane", name: "Seat", role: "generalist", servers: "nats://127.0.0.1:1", kind: "agent", tls: false,
    subscribe: [], allowSubscribe: [], allowPublish: [], id: "seat_pi", connector: "pi",
  };
  const broker = new Broker();
  const agent = new MeshAgent(config);
  agent.on("error", () => {});
  const inside = agent as unknown as { owner: { endpoint: () => unknown }; _connected: boolean; _transportConnected: boolean };
  inside.owner.endpoint = () => broker;
  inside._connected = true;
  inside._transportConnected = true;
  Object.defineProperty(agent, "ep", { get: () => { throw new Error("adapter read agent.ep"); } });

  const errors: string[] = [];
  const events = new PiEvents(agent, "plane", (error) => errors.push(error.message), true);
  const session = "pi-plane-port";
  const path = join(root, `${session}.jsonl`);
  await events.start(session, path, true);
  events.settle();
  appendFileSync(path,
    `${JSON.stringify({ type: "session", id: session })}\n` +
    `${JSON.stringify({ type: "message", id: "m1-user", message: { role: "user", content: "hi", timestamp: T - 1 } })}\n` +
    `${JSON.stringify({ type: "message", id: "m1", timestamp: new Date(T).toISOString(), message: { role: "assistant", content: [{ type: "text", text: "hello" }], stopReason: "stop", timestamp: T } })}\n`);
  events.flush(session, path);
  await (events as unknown as { pending: Promise<void> }).pending;
  await (events as unknown as { holder?: { settled(): Promise<void> } }).holder?.settled();
  const types = broker.events.map((e) => String(e.type));
  check("1a its run opens, answers and finishes on the recording broker",
    types.includes("RUN_STARTED") && types.includes("TEXT_MESSAGE_CONTENT") && types.includes("RUN_FINISHED"), { types, errors });
  await events.shutdown().catch(() => {});
} catch (e) {
  check(`scenario threw: ${(e as Error).stack ?? (e as Error).message}`, false);
} finally {
  rmSync(root, { recursive: true, force: true });
  finish();
  process.exit();
}
