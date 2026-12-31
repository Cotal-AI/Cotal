// Disposable native plugin for the shared-tools arm only. The driver owns the two
// fresh root IDs. Neither the provider nor a session event gets to claim a route.
import { readFileSync, appendFileSync } from "node:fs";
import { MeshAgent, type AgentConfig } from "@cotal-ai/connector-core";
import { buildCotalTools2 } from "../src/tools.js";
import { SeatRoutes } from "../src/seat-routes.js";
import type { OpenCode2Context } from "../src/opencode2-types.js";

export default { id: "shared-tools-test", async setup(ctx: OpenCode2Context) {
  const servers = process.env.TEST_LOOPBACK_BROKER!;
  const file = process.env.TEST_ROOT_PAIR!;
  if (!/^nats:\/\/127\.0\.0\.1:\d+$/.test(servers) || !file) throw Error("needs an isolated broker and root pair");
  appendFileSync(file + ".ready", "setup\n");
  const routes = new SeatRoutes();
  const seats = ["route_a", "route_b"].map(name => {
    const config: AgentConfig = { name, id: name, servers, space: "oc2-idle", kind: "agent", tls: false,
      subscribe: [], allowSubscribe: [], allowPublish: [], connector: "opencode" };
    const agent = new MeshAgent(config);
    const dm = buildCotalTools2(agent, config, () => {}).find(t => t.name === "cotal_dm")!;
    return { agent, dm };
  });
  let bound = false;
  const stop = async () => { await Promise.all(seats.map(s => s.agent.stop())); };
  try {
    await Promise.all(seats.map(s => s.agent.start()));
    const dm = seats[0]!.dm;
    await ctx.tool.transform(editor => editor.add({ ...dm, async execute(args, context) {
      if (!bound) {
        const ids: unknown = JSON.parse(readFileSync(file, "utf8"));
        if (!Array.isArray(ids) || ids.length !== 2 || !ids.every(id => typeof id === "string" && id) || ids[0] === ids[1]) throw Error("invalid root pair");
        seats.forEach(({ dm }, i) => routes.register(ids[i], () => {}, [dm]));
        bound = true;
      }
      try {
        const result = await routes.execute(dm.name, args, context);
        appendFileSync(file + ".checks", "returned\n");
        return result;
      } catch (error) {
        if (!(error instanceof Error) || error.message !== "OpenCode session has no registered tool") throw error;
        appendFileSync(file + ".checks", "unbound\n");
        return { content: "unbound test session" };
      }
    } }));
    return stop;
  } catch (error) { await stop(); throw error; }
} };
