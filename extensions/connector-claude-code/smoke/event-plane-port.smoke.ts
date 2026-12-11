/**
 * Claude Code's two event planes, the transcript plane and the structured host's stream, reach the
 * mesh through `MeshAgent.eventPlane` and never through `agent.ep`. The agent here is a real MeshAgent
 * that never connects: its owner reads a recording broker instead of the endpoint, and its `ep` throws
 * on any read, so a plane that still reaches for the endpoint fails to start instead of publishing.
 *
 * No broker process is needed.
 *
 * Run: pnpm smoke:claude-event-plane-port
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Part } from "@cotal-ai/core";
import { MeshAgent, type AgentConfig, type AguiEvent } from "@cotal-ai/connector-core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { createClaudeEventPlane } from "../src/claude-events.js";
import { StructuredEvents } from "../src/structured-events.js";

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

function rig(id: string): { agent: MeshAgent; broker: Broker; config: AgentConfig; root: string } {
  const root = mkdtempSync(join(tmpdir(), "claude-plane-port-"));
  roots.push(root);
  process.env.COTAL_WORKSPACE_ROOT = root;
  const config: AgentConfig = {
    space: "planeport", name: "Seat", role: "generalist", servers: "nats://127.0.0.1:1", kind: "agent", tls: false,
    subscribe: [], allowSubscribe: [], allowPublish: [], id, connector: "claude", eventPayloadsWithheld: true,
  };
  const broker = new Broker();
  const agent = new MeshAgent(config);
  agent.on("error", () => {});
  const inside = agent as unknown as { owner: { endpoint: () => unknown }; _connected: boolean; _transportConnected: boolean };
  inside.owner.endpoint = () => broker;
  inside._connected = true;
  inside._transportConnected = true;
  Object.defineProperty(agent, "ep", { get: () => { throw new Error("adapter read agent.ep"); } });
  return { agent, broker, config, root };
}

async function until(read: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (!read()) {
    if (Date.now() > deadline) return false;
    await sleep(25);
  }
  return true;
}

try {
  console.log("[1] the transcript plane publishes its first frame through eventPlane");
  {
    const { agent, broker, config, root } = rig("seat_transcript");
    let plane: ReturnType<typeof createClaudeEventPlane> | undefined;
    let error: unknown;
    try {
      plane = createClaudeEventPlane(agent, config, process.env);
    } catch (e) {
      error = e;
    }
    check("1a the plane is created", plane !== undefined, String(error));
    let types: string[] = [];
    if (plane) {
      const thread = "sess-plane-port";
      const transcript = join(root, `${thread}.jsonl`);
      const record = (o: Record<string, unknown>): string => JSON.stringify({ sessionId: thread, timestamp: new Date().toISOString(), ...o }) + "\n";
      writeFileSync(transcript,
        record({ type: "user", uuid: "u-1", promptId: "prompt-1", origin: { kind: "human" }, message: { content: "prompt 1" } }) +
        record({ type: "assistant", uuid: "a-1", message: { id: "msg-1", content: [{ type: "text", text: "answer-1" }] } }));
      plane.events.adopt(transcript, "startup");
      plane.events.flush(transcript);
      await plane.events.settled();
      await until(() => broker.events.some((e) => e.type === "TEXT_MESSAGE_CONTENT"), 3_000);
      types = broker.events.map((e) => String(e.type));
      plane.stop();
      await plane.events.close().catch(() => {});
    }
    check("1b the run's opening and its answer reach the recording broker", types.includes("RUN_STARTED") && types.includes("TEXT_MESSAGE_CONTENT"), types);
  }

  console.log("[2] the structured host's stream publishes through eventPlane");
  {
    const { agent, broker, config } = rig("seat_structured");
    const failures: string[] = [];
    let events: StructuredEvents | undefined;
    let error: unknown;
    try {
      events = new StructuredEvents(agent, config, "thread-structured", () => failures.push("failed"));
    } catch (e) {
      error = e;
    }
    check("2a the stream is created", events !== undefined, String(error));
    let types: string[] = [];
    if (events) {
      const run = events.track("run-1");
      run.start();
      run.close("success");
      await events.drain();
      await until(() => broker.events.some((e) => e.type === "RUN_FINISHED"), 3_000);
      types = broker.events.map((e) => String(e.type));
    }
    check("2b its run opens and finishes on the recording broker", types.includes("RUN_STARTED") && types.includes("RUN_FINISHED") && failures.length === 0, { types, failures });
  }
} catch (e) {
  check(`scenario threw: ${(e as Error).stack ?? (e as Error).message}`, false);
} finally {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
  finish();
  process.exit();
}
