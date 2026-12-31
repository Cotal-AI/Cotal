/**
 * OpenCode 1.x's event plane and its retired-log reaper reach the agent through `MeshAgent.eventPlane`
 * and never through `agent.ep`. The agent here is a real MeshAgent that never connects: its owner
 * reads a recording broker instead of the endpoint, and its `ep` throws on any read, so code that
 * still reaches for the endpoint fails instead of publishing or reaping.
 *
 * The OpenCode 2.x plane is built inside `setupSession` and needs a live OpenCode server to reach;
 * the connector boundary cell covers its two lines.
 *
 * No broker process and no OpenCode are needed.
 *
 * Run: pnpm smoke:opencode-event-plane-port
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Part } from "@cotal-ai/core";
import { MeshAgent, type AgentConfig, type AguiEvent } from "@cotal-ai/connector-core";
import { createSuite } from "@cotal-ai/smoke-kit";
import type { OpenCodeMessageWithParts } from "../src/agui-source.js";
import { newEventHolder } from "../src/event-holder.js";
import { pluginIo } from "../src/plugin-io.js";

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

const root = mkdtempSync(join(tmpdir(), "opencode-plane-port-"));
process.env.COTAL_WORKSPACE_ROOT = root;

const config: AgentConfig = {
  space: "planeport", name: "Seat", role: "generalist", servers: "nats://127.0.0.1:1", kind: "agent", tls: false,
  subscribe: [], allowSubscribe: [], allowPublish: [], id: "seat_opencode", connector: "opencode", eventPayloadsWithheld: true,
};
const broker = new Broker();
const agent = new MeshAgent(config);
agent.on("error", () => {});
const inside = agent as unknown as { owner: { endpoint: () => unknown }; _connected: boolean; _transportConnected: boolean };
inside.owner.endpoint = () => broker;
inside._connected = true;
inside._transportConnected = true;
Object.defineProperty(agent, "ep", { get: () => { throw new Error("adapter read agent.ep"); } });

try {
  console.log("[1] the 1.x session plane publishes through eventPlane");
  {
    let messages: OpenCodeMessageWithParts[] = [];
    const holder = newEventHolder({
      agent, config, commands: {},
      opencodeApi: async <T>() => messages as unknown as T,
      turnEndedAt: new Map(), deltaStreams: new Map(),
      log: () => {}, setLock: () => {},
    });
    const session = "ses_plane_port";
    holder.adopt(session);
    await holder.settled();
    messages = [{
      info: { id: "msg_1", role: "assistant", time: { created: 1, completed: 9 } },
      parts: [{ id: "prt_1", messageID: "msg_1", type: "text", text: "hello", time: { start: 1, end: 2 } }],
    } as OpenCodeMessageWithParts];
    holder.flush(session);
    await holder.settled();
    await until(() => broker.events.some((e) => e.type === "TEXT_MESSAGE_CONTENT"), 3_000);
    const types = broker.events.map((e) => String(e.type));
    check("1a its run and answer reach the recording broker", types.includes("RUN_STARTED") && types.includes("TEXT_MESSAGE_CONTENT"), types);
    await holder.close().catch(() => {});
  }

  console.log("[2] the retired-log reaper keys its directory through eventPlane");
  {
    const io = pluginIo({ agent, config, serverUrl: "http://127.0.0.1:1", serverAuth: "" });
    const reaped = await io.reapRetiredWal("ses_retired", true).then(() => "settled", (e: Error) => e.message);
    check("2a reaping a retired session's log settles instead of throwing", reaped === "settled", reaped);
  }
} catch (e) {
  check(`scenario threw: ${(e as Error).stack ?? (e as Error).message}`, false);
} finally {
  rmSync(root, { recursive: true, force: true });
  finish();
  process.exit();
}
