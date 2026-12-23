/**
 * Observation only: print what an explicit non-launching Manager instance does through the
 * ordinary endpoint tools. It has no assertions and is not acceptance coverage.
 *
 * Run: pnpm exec tsx extensions/connector-core/smoke/static-explicit-instance.observation.smoke.ts
 */
import type { AgentConfig } from "../src/config.js";
import { MeshAgent } from "../src/agent.js";
import { cotalToolSpecs } from "../src/tool-specs.js";

const launcher = "a".repeat(26);
const explicit = "b".repeat(26);
const config: AgentConfig = {
  space: "observation", name: "caller", id: "caller", lifecycleUid: "c".repeat(26),
  managerInstanceId: launcher, staticManagerInstancePinned: true, creds: async () => "not-used",
  servers: "nats://127.0.0.1:1", kind: "agent", tls: false,
  subscribe: [], allowSubscribe: [], allowPublish: [],
};
const calls: Array<{ operation: string; instanceId?: string }> = [];
const agent = new MeshAgent(config);
(agent as unknown as { ep: unknown }).ep = {
  principal: { owner: "local", actor: "caller" },
  discoverService: async (_endpoint: string, opts: { instanceId?: string }) => {
    calls.push({ operation: "describe", instanceId: opts.instanceId });
    return { endpoint: "manager", owner: "local", responder: { instanceId: opts.instanceId, epoch: 0 }, commands: new Map() };
  },
  invokeService: async (_endpoint: string, command: string, _args: unknown, opts: { instanceId?: string }) => {
    calls.push({ operation: command, instanceId: opts.instanceId });
    return { reply: { ok: true, data: {} }, responder: { instanceId: opts.instanceId, epoch: 0 } };
  },
};
(agent as unknown as { _connected: boolean })._connected = true;
const tools = cotalToolSpecs(config);
const describe = tools.find((tool) => tool.name === "cotal_describe")!;
const invoke = tools.find((tool) => tool.name === "cotal_invoke")!;

const described = await describe.run(agent, config, { endpoint: "manager", instance: explicit, refresh: true });
const invoked = await invoke.run(agent, config, { endpoint: "manager", command: "turn-pending", self: true, instance: explicit });
console.log(JSON.stringify({ launcher, explicit, calls, described: described.text, invoked: invoked.text }, null, 2));
