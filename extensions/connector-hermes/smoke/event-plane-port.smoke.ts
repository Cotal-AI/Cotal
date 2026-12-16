/**
 * Hermes's event plane reaches the mesh through `MeshAgent.eventPlane` and never through `agent.ep`.
 * The agent here is a real MeshAgent that never connects: its owner reads a recording broker instead
 * of the endpoint, and its `ep` throws on any read, so a plane that still reaches for the endpoint
 * fails to start instead of publishing.
 *
 * No broker process is needed.
 *
 * Run: pnpm smoke:hermes-event-plane-port
 */
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Part } from "@cotal-ai/core";
import { MeshAgent, type AgentConfig, type AguiEvent } from "@cotal-ai/connector-core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { startHermesEvents } from "../src/events.js";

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

async function until(read: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (!read()) {
    if (Date.now() > deadline) return false;
    await sleep(25);
  }
  return true;
}

const root = mkdtempSync(join(tmpdir(), "hermes-plane-port-"));
process.env.COTAL_WORKSPACE_ROOT = root;

try {
  console.log("[1] the Hermes plane publishes its first run through eventPlane");
  const config: AgentConfig = {
    space: "planeport", name: "Seat", role: "generalist", servers: "nats://127.0.0.1:1", kind: "agent", tls: false,
    subscribe: [], allowSubscribe: [], allowPublish: [], id: "seat_hermes", connector: "hermes", eventPayloadsWithheld: true,
  };
  const broker = new Broker();
  const agent = new MeshAgent(config);
  agent.on("error", () => {});
  const inside = agent as unknown as { owner: { endpoint: () => unknown }; _connected: boolean; _transportConnected: boolean };
  inside.owner.endpoint = () => broker;
  inside._connected = true;
  inside._transportConnected = true;
  Object.defineProperty(agent, "ep", { get: () => { throw new Error("adapter read agent.ep"); } });

  const journal = join(root, "thread-hermes.jsonl");
  writeFileSync(journal, "");
  const events = startHermesEvents(agent, config, journal);
  let seq = 0;
  const write = (r: Record<string, unknown>) => appendFileSync(journal, `${JSON.stringify({ rid: `w${++seq}`, ts: Date.now(), ...r })}\n`);
  write({ k: "start", key: "m" });
  write({ k: "assistant", content: "hello", reasoning: "", calls: [] });
  write({ k: "done", key: "m", outcome: "success" });
  events.holder.flush(journal);
  await events.holder.settled();
  await until(() => broker.events.some((e) => e.type === "RUN_FINISHED"), 3_000);
  const types = broker.events.map((e) => String(e.type));
  check("1a its run opens, answers and finishes on the recording broker",
    types.includes("RUN_STARTED") && types.includes("TEXT_MESSAGE_CONTENT") && types.includes("RUN_FINISHED"), types);
  await events.close().catch(() => {});
} catch (e) {
  check(`scenario threw: ${(e as Error).stack ?? (e as Error).message}`, false);
} finally {
  rmSync(root, { recursive: true, force: true });
  finish();
  process.exit();
}
