/**
 * Jcode's event plane reaches the mesh through `MeshAgent.eventPlane` and never through `agent.ep`.
 * The agent here is a real MeshAgent that never connects: its owner reads a recording broker instead
 * of the endpoint, and its `ep` throws on any read, so a plane that still reaches for the endpoint
 * fails to start instead of publishing.
 *
 * No broker process and no Jcode are needed.
 *
 * Run: pnpm smoke:jcode-event-plane-port
 */
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Part } from "@cotal-ai/core";
import { MeshAgent, type AgentConfig, type AguiEvent } from "@cotal-ai/connector-core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { jcodeJournalPath } from "../src/agui-source.js";
import { createJcodeEventPlane } from "../src/event-plane.js";
import type { HostTurnState } from "../src/host-turns.js";
import type { ShortSocketHome } from "../src/private-state.js";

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

const SID = "session_plane_port";
const root = mkdtempSync(join(tmpdir(), "jcode-plane-port-"));

try {
  console.log("[1] the Jcode plane publishes its first run through eventPlane");
  const config: AgentConfig = {
    space: "planeport", name: "Seat", role: "generalist", servers: "nats://127.0.0.1:1", kind: "agent", tls: false,
    subscribe: [], allowSubscribe: [], allowPublish: [], id: "seat_jcode", connector: "jcode", eventPayloadsWithheld: true,
  };
  const broker = new Broker();
  const agent = new MeshAgent(config);
  agent.on("error", () => {});
  const inside = agent as unknown as { owner: { endpoint: () => unknown }; _connected: boolean; _transportConnected: boolean };
  inside.owner.endpoint = () => broker;
  inside._connected = true;
  inside._transportConnected = true;
  Object.defineProperty(agent, "ep", { get: () => { throw new Error("adapter read agent.ep"); } });

  const jcodeHome = join(root, "home");
  mkdirSync(join(jcodeHome, "sessions"), { recursive: true });
  const journal = jcodeJournalPath(jcodeHome, SID);
  writeFileSync(journal, "");
  const hostState = { sessionId: SID, eventJournal: journal } as unknown as HostTurnState;
  const socketHome = { jcodeHome, socketDir: root, dispose: () => {} } as ShortSocketHome;
  // The workspace root exists before a seat starts: the event-WAL helper creates the tree below it, not the root.
  const workspaceRoot = join(root, "ws");
  mkdirSync(workspaceRoot);
  const plane = createJcodeEventPlane({ agent, config, hostState, socketHome, eventsArmed: true, eventsWorkspaceRoot: workspaceRoot });
  const events = plane.events!;
  events.adopt(journal);
  await events.settled();
  appendFileSync(journal, `${JSON.stringify({ append_messages: [{ role: "assistant", content: [{ type: "text", text: "hello" }] }] })}\n`);
  events.flush(journal);
  await events.settled();
  await until(() => broker.events.some((e) => e.type === "TEXT_MESSAGE_CONTENT"), 3_000);
  const types = broker.events.map((e) => String(e.type));
  check("1a its run and answer reach the recording broker", types.includes("RUN_STARTED") && types.includes("TEXT_MESSAGE_CONTENT"), types);
  plane.eventWaitStop.abort();
  await events.close().catch(() => {});
  await plane.releaseEventFiles();
} catch (e) {
  check(`scenario threw: ${(e as Error).stack ?? (e as Error).message}`, false);
} finally {
  rmSync(root, { recursive: true, force: true });
  finish();
  process.exit();
}
