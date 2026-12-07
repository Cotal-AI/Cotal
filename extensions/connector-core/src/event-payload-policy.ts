import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { NATIVE_GATEWAY_TOOLS, registerCotalGatewayTools } from "./gateway.js";
import { cotalToolSpecs } from "./tool-specs.js";

function registeredToolNames(): Set<string> {
  // Use the full native catalog, including tools restricted to user-auth seats.
  const names = new Set(cotalToolSpecs({
    space: "catalog", name: "catalog", servers: "nats://127.0.0.1:1", kind: "agent", tls: false,
    subscribe: [], allowSubscribe: [], allowPublish: [], capabilities: ["spawn", "run", "tags"],
    userAuth: { owner: "catalog", actor: "catalog", sentinelCreds: "", bearerCmd: [] },
  }).map(spec => spec.name));
  // Collect the gateway's actual registrations without connecting its server or running any tools.
  const server = new McpServer({ name: "catalog", version: "0" });
  const register = server.registerTool.bind(server);
  server.registerTool = (name, config, run) => {
    names.add(name);
    return register(name, config, run);
  };
  const unavailable = (): never => { throw new Error("The tool catalog does not serve calls."); };
  registerCotalGatewayTools(server, {
    account: unavailable, open: unavailable, find: unavailable, close: unavailable, participate: unavailable,
  }, "catalog", { tools: NATIVE_GATEWAY_TOOLS });
  return names;
}

let ownTools: Set<string> | undefined;
const mcpTool = /^mcp__.+__(cotal_[a-z0-9_]+)$/;

/** Cotal tool payloads are excluded by registered identity, not by secret-shaped text. */
export function isCotalPayloadExcludedTool(name: string): boolean {
  return (ownTools ??= registeredToolNames()).has(mcpTool.exec(name)?.[1] ?? name);
}
