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
const mcpTool = /^mcp__.+__(cotal_[a-z0-9_]+)$/;

/** A tool's name with the MCP server prefix removed, which is the identity SPEC 13.19 names: a
 *  tool that shares a registered Cotal tool's bare name is that tool for every rule here,
 *  whichever server served it. */
export function bareCotalToolName(name: string): string {
  return mcpTool.exec(name)?.[1] ?? name;
}

/** Cotal tool payloads are excluded by registered identity, not by secret-shaped text. */
export function isCotalPayloadExcludedTool(name: string): boolean {
  return (ownTools ??= registeredToolNames()).has(bareCotalToolName(name));
}

/** Whether a call is Cotal's `cotal_run`, by the same bare-name identity the exclusion uses. Its
 *  result is read for the run it started (`run-started.ts`), and no other tool's is. */
export function isCotalRunTool(name: string): boolean {
  return bareCotalToolName(name) === "cotal_run";
}
