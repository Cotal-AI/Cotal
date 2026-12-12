import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { NATIVE_GATEWAY_TOOLS, registerCotalGatewayTools } from "./gateway.js";
import { cotalToolSpecs } from "./tool-specs.js";

function registeredToolNames(): Set<string> {
  const names = new Set(cotalToolSpecs({
    space: "catalog", name: "catalog", servers: "nats://127.0.0.1:1", kind: "agent", tls: false,
    subscribe: [], allowSubscribe: [], allowPublish: [], capabilities: ["spawn", "run", "artifacts"],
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
/** An MCP-qualified tool name, `mcp__<server>__<tool>`. The tool part holds no `__`, so a server whose
 *  name contains one is not split inside it. */
const mcpTool = /^mcp__.+__([a-z0-9]+(?:_[a-z0-9]+)*)$/;

/** Cotal tool payloads are excluded by registered identity, not by secret-shaped text: a bare name, or
 *  the tool part of an MCP-qualified one, that this package registers. */
export function isCotalPayloadExcludedTool(name: string): boolean {
  const tools = (ownTools ??= registeredToolNames());
  return tools.has(name) || tools.has(mcpTool.exec(name)?.[1] ?? "");
}
