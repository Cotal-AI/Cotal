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
import { cotalToolSpecs, type ToolResult } from "./tool-specs.js";
import type { MeshAgent } from "./agent.js";
import type { AgentConfig } from "./config.js";
import { stalledInboxNotice } from "./tool-specs-inbox.js";

/** A tool result as MCP content: its text, its structured data as text too, and its images. */
function toolResultContent(r: ToolResult) {
  const content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[] = [{ type: "text" as const, text: r.text }];
  // Structured content rides with its JSON as text too, for clients that read only the text.
  if (r.structured) content.push({ type: "text" as const, text: JSON.stringify(r.structured) });
  for (const image of r.images ?? []) content.push({ type: "image" as const, data: image.data, mimeType: image.mimeType });
  const structured = r.structured ? { structuredContent: r.structured } : {};
  return r.isError ? { content, ...structured, isError: true as const } : { content, ...structured };
}

/** Register the Cotal tool surface (roster, inbox, send, dm, anycast, status, channels,
 *  channel_info, join, leave, spawn, feedback) on an MCP server. `source` names the
 *  hosting connector for outgoing feedback. `emptyInboxNote` describes a prior hook handoff
 *  only when an ordinary inbox read has no unread items. */
export function registerCotalTools(server: McpServer, agent: MeshAgent, config: AgentConfig, source?: string, env?: NodeJS.ProcessEnv, emptyInboxNote?: () => string | undefined, inboxScope?: "pull-only"): void {
  // No schemaless branch. Registering a tool WITHOUT an `inputSchema` is what let a no-argument
  // tool accept `{owner, actor}` and drop it: the host has nothing to check against, so it forwards
  // whatever arrived. Every spec now carries a closed object, empty ones included, and the host
  // refuses the extras for us.
  for (const spec of cotalToolSpecs(config, source, env, undefined, emptyInboxNote)) {
    server.registerTool(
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
    );
  }
}
