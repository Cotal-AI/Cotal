/**
 * MCP renderer for the Cotal tool surface.
 *
 * The tools themselves are defined once, platform-neutrally, in {@link cotalToolSpecs}
 * ({@link ./tool-specs.ts}); this just renders each onto an {@link McpServer}. The
 * Claude Code connector builds its own server (with platform-specific capabilities) and
 * calls {@link registerCotalTools}. The OpenCode connector renders the same specs as
 * native plugin tools — so the surface stays identical across adapters.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { currentToolConfig, cotalToolSpecs, type ToolResult } from "./tool-specs.js";
import type { MeshAgent } from "./agent.js";
import type { AgentConfig } from "./config.js";
import { stalledInboxNotice } from "./tool-specs-inbox.js";

/** A tool result as MCP content: its text, its images, and, where the host takes it, its structured
 *  data as text too. The one renderer for every surface, so a result's images cannot reach the
 *  model on one and be dropped on another. `structured` is off for the remote gateway, whose
 *  clients have never been sent `structuredContent` or the JSON text beside it. */
export function toolResultContent(r: ToolResult, structured = true) {
  const content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[] = [{ type: "text" as const, text: r.text }];
  // Structured content rides with its JSON as text too, for clients that read only the text.
  const data = structured ? r.structured : undefined;
  if (data) content.push({ type: "text" as const, text: JSON.stringify(data) });
  for (const image of r.images ?? []) content.push({ type: "image" as const, data: image.data, mimeType: image.mimeType });
  const extra = data ? { structuredContent: data } : {};
  return r.isError ? { content, ...extra, isError: true as const } : { content, ...extra };
}

/** Register the Cotal tools offered to this session on an MCP server. `source` names the
 *  hosting connector for outgoing feedback. `emptyInboxNote` describes a prior hook handoff
 *  only when an ordinary inbox read has no unread items. */
export function registerCotalTools(server: McpServer, agent: MeshAgent, config: AgentConfig, source?: string, env?: NodeJS.ProcessEnv, emptyInboxNote?: (read: readonly string[]) => string | undefined, inboxScope?: "pull-only"): void {
  const handles = new Map<string, ReturnType<McpServer["registerTool"]>>();
  // No schemaless branch. Registering a tool WITHOUT an `inputSchema` is what let a no-argument
  // tool accept `{owner, actor}` and drop it: the host has nothing to check against, so it forwards
  // whatever arrived. Every spec now carries a closed object, empty ones included, and the host
  // refuses the extras for us.
  const refresh = () => {
    const specs = cotalToolSpecs(currentToolConfig(agent, config), source, env, undefined, emptyInboxNote);
    const visible = new Set(specs.map(spec => spec.name));
    for (const [name, handle] of handles) {
      if (visible.has(name)) continue;
      handle.remove();
      handles.delete(name);
    }
    for (const spec of specs) {
      if (handles.has(spec.name)) continue;
      handles.set(spec.name, server.registerTool(
        spec.name,
        { title: spec.title, description: spec.description, inputSchema: spec.schema, annotations: spec.annotations },
        async (args: Record<string, unknown>, extra) => {
          const input = inboxScope && spec.name === "cotal_inbox" ? { ...args, scope: inboxScope } : args;
          const result = toolResultContent(await spec.run(agent, config, input, inboxScope ? { signal: extra.signal } : undefined));
          if (source === "claude-code" && spec.name !== "cotal_inbox") {
            const notice = stalledInboxNotice(agent);
            if (notice) result.content.push({ type: "text", text: notice });
          }
          return result;
        },
      ));
    }
  };
  refresh();
  if (config.userAuth) agent.on("capabilities-changed", refresh);
}
