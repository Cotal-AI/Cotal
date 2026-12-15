/**
 * Three tools read the endpoint for a value of their own: cotal_dm's size refusal names the broker's
 * message limit, cotal_endpoints lists the registry's page and cotal_describe resolves a command
 * surface. Each reads it through the agent's logic port. The agent here has an `ep` that throws on any
 * read, so a tool that still reaches for the endpoint answers with that error instead of the port's
 * value. The agent is a real, never-connected MeshAgent whose owner reads a recording stand-in.
 *
 * No broker is needed.
 *
 * Run: pnpm smoke:tool-specs-port
 */
import { createSuite } from "@cotal-ai/smoke-kit";
import { MeshAgent } from "../src/agent.js";
import type { AgentConfig } from "../src/config.js";
import { cotalToolSpecs } from "../src/tool-specs.js";

const { check, finish } = createSuite();

const cfg: AgentConfig = {
  name: "alice", role: "reviewer", space: "demo", servers: "nats://127.0.0.1:1", kind: "agent", tls: false,
  subscribe: [], allowSubscribe: [], allowPublish: [], id: "alice_agent",
};

const page = { rows: [{ endpoint: "com.example.orders" }], source: "grants" };
const service = {
  endpoint: "com.example.orders", owner: "o", caller: { owner: "o", actor: "a", uid: "u" },
  responder: { instanceId: "i1", epoch: 3 }, commands: new Map(),
};

function stubAgent(): { agent: MeshAgent; asked: string[] } {
  const asked: string[] = [];
  const tooBig = Object.assign(new Error("max_payload exceeded"), { name: "InvalidArgumentError" });
  const agent = new MeshAgent(cfg);
  agent.on("error", () => {});
  const answers = {
    get maxPayload() { asked.push("maxPayload"); return 4096; },
    listEndpoints: async () => (asked.push("listEndpoints"), { reply: { reply: { ok: true } }, page }),
    describeService: async () => (asked.push("describeService"), service),
  };
  (agent as unknown as { owner: { endpoint: () => unknown } }).owner.endpoint = () => answers;
  Object.defineProperty(agent, "ep", { get: () => { throw new Error("adapter read agent.ep"); } });
  Object.defineProperty(agent, "dm", { value: async () => { throw tooBig; } });
  return { agent, asked };
}

const tool = (name: string) => {
  const spec = cotalToolSpecs(cfg, "smoke").find((s) => s.name === name);
  if (!spec) throw new Error(`no ${name} tool`);
  return spec;
};
const text = (reply: unknown): string => (typeof reply === "string" ? reply : (reply as { text: string }).text);

try {
  console.log("[1] cotal_dm's size refusal names the limit read through the port");
  {
    const { agent, asked } = stubAgent();
    const reply = text(await tool("cotal_dm").run(agent, cfg, { to: "bob", text: "hi" }));
    check("1a the refusal names the 4096-byte limit", reply.includes("4096-byte message limit"), reply);
    check("1b the limit came through the port", asked.includes("maxPayload"), asked);
  }

  console.log("[2] cotal_endpoints lists through the port");
  {
    const { agent, asked } = stubAgent();
    const reply = text(await tool("cotal_endpoints").run(agent, cfg, {}));
    check("2a the page is listed", reply.includes("1 endpoints this session can call (source: grants)") && reply.includes("com.example.orders"), reply);
    check("2b the listing came through the port", asked.includes("listEndpoints"), asked);
  }

  console.log("[3] cotal_describe resolves through the port");
  {
    const { agent, asked } = stubAgent();
    const reply = text(await tool("cotal_describe").run(agent, cfg, { endpoint: "com.example.orders" }));
    check("3a the surface is described", reply.includes("com.example.orders: owner o, instance i1, epoch 3, 0 commands."), reply);
    check("3b the surface came through the port", asked.includes("describeService"), asked);
  }
} catch (e) {
  check(`scenario threw: ${(e as Error).stack ?? (e as Error).message}`, false);
} finally {
  finish();
  process.exit();
}
