import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { MeshAgent } from "../src/agent.js";
import { cotalToolSpecs } from "../src/tool-specs.js";
import type { AgentConfig } from "../src/config.js";

async function settledBinding(agent: MeshAgent) {
  const end = performance.now() + 10_000;
  for (;;) {
    let native: ReturnType<MeshAgent["ep"]["nativeConnections"]>;
    try { native = agent.ep.nativeConnections(); }
    catch (error) {
      if (!(error instanceof Error) || !error.message.startsWith("endpoint connection inventory is unsettled:") || performance.now() >= end)
        throw error;
      await delay(Math.min(50, Math.max(0, end - performance.now())));
      continue;
    }
    return { native, caller: agent.ep.serviceRailCaller() };
  }
}

export async function checkedEndpointTools(input: { servers: string; space: string; sentinelCreds: string; token: string;
  owner: string; actor: string; lifecycleUid: string; endpoint: string; instanceId: string; renew?(): Promise<string> }) {
  const { servers, space, sentinelCreds, token, owner, actor, lifecycleUid, endpoint, instanceId } = input;
  let first = true;
  const config: AgentConfig = { servers, space, tls: false, id: actor, name: actor, lifecycleUid, kind: "agent", subscribe: [], allowSubscribe: [], allowPublish: [],
    userAuth: { owner, actor, sentinelCreds, bearer: async () => {
      if (first) { first = false; return token; }
      return input.renew ? input.renew() : token;
    } }, channelProfile: "service-checked", checkedEndpointIngress: true };
  const agent = new MeshAgent(config);
  let initial: Awaited<ReturnType<typeof settledBinding>>;
  try {
    void agent.start().catch(() => undefined);
    await agent.waitUntilConnected();
    initial = await settledBinding(agent);
  } catch (error) { await agent.stop(); throw error; }
  const tools = cotalToolSpecs(config), coordinates = { endpoint, instance: instanceId };
  const call = async (name: string, args: Record<string, unknown>) => {
    const tool = tools.find(t => t.name === name);
    assert.ok(tool, `${name} is offered to an ordinary agent`);
    return tool.run(agent, config, tool.schema.parse(args));
  };
  const { native: before, caller } = initial;
  assert.equal(before.length, 1);
  const nativeConfig = { ...config, checkedEndpointIngress: undefined };
  for (const name of ["cotal_describe", "cotal_invoke"]) {
    const stock = cotalToolSpecs(nativeConfig).find(tool => tool.name === name)!;
    assert.equal(stock.schema.safeParse({ ...coordinates, ...(name === "cotal_invoke" ? { command: "ping" } : {}), checked: true }).success, false);
  }
  return {
    describe: (args: Record<string, unknown> = {}) => call("cotal_describe", { ...coordinates, checked: true, ...args }),
    invoke: (args: Record<string, unknown> = {}) => call("cotal_invoke", { ...coordinates, command: "ping", args: {}, checked: true, ...args }),
    invokeFollowing: () => agent.invokeEndpoint(endpoint, "ping", {}, { checked: true, instanceId, follow: true }),
    reconnect: () => call("cotal_reconnect", {}),
    binding: () => settledBinding(agent),
    async assertSameConnection() {
      const current = await settledBinding(agent);
      assert.deepEqual(current.native, before);
      assert.deepEqual(current.caller, caller);
    },
    stop: () => agent.stop(),
  };
}
