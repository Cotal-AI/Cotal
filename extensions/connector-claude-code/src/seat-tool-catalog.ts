import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { currentToolConfig, cotalToolSpecs, toolResultContent, type AgentConfig, type ToolResult } from "@cotal-ai/connector-core";
import type { ClaudeWorkerHandle } from "./seat-surface.js";

export function watchSeatToolCatalog(
  server: McpServer,
  worker: ClaudeWorkerHandle,
  config: AgentConfig,
  env: NodeJS.ProcessEnv,
  call: (name: string, args: Record<string, unknown>) => Promise<ToolResult>,
): () => void {
  const handles = new Map<string, ReturnType<McpServer["registerTool"]>>();
  const specs = cotalToolSpecs({ ...config, liveRightsAsk: true }, "claude-code", env, undefined, undefined, undefined, true);
  const refresh = () => {
    const visible = new Set(cotalToolSpecs(currentToolConfig(worker.agent, config), "claude-code", env).map(spec => spec.name));
    for (const spec of specs) {
      const handle = handles.get(spec.name);
      if (visible.has(spec.name) && !handle) {
        handles.set(spec.name, server.registerTool(
          spec.name, { title: spec.title, description: spec.description, inputSchema: spec.schema, annotations: spec.annotations },
          async (args: Record<string, unknown>) => toolResultContent(await call(spec.name, args)),
        ));
      } else if (!visible.has(spec.name) && handle) {
        handle.remove();
        handles.delete(spec.name);
      }
    }
  };
  refresh();
  worker.agent.on("capabilities-changed", refresh);
  return () => {
    worker.agent.off("capabilities-changed", refresh);
    for (const handle of handles.values()) handle.remove();
  };
}
