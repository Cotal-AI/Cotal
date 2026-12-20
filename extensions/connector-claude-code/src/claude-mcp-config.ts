/**
 * Claude Code's config for one MCP definition from Cloud, and the check a stored entry meets again at
 * each launch: the entry must be one that `claudeServerConfig` would write for a definition that
 * passes the rules of a create now, naming only the variables the launch allows.
 */
import {
  AGENT_MCP_ARGS_MAX, AGENT_MCP_ENV_NAME_PATTERN, AGENT_MCP_HEADER_NAME_PATTERN, AGENT_MCP_MAP_MAX, AGENT_MCP_NAME_PATTERN,
  canonicalJson, mcpDefinitionDefect, type McpDefinition, type McpSlot,
} from "@cotal-ai/core";
import { McpRefused } from "@cotal-ai/connector-core";

/** Cotal's own server names, never touched by a change from Cloud. */
export const RESERVED = /^cotal(?:-|$)/;
const NAME = new RegExp(AGENT_MCP_NAME_PATTERN);
const ENV_NAME = new RegExp(AGENT_MCP_ENV_NAME_PATTERN);
const HEADER_NAME = new RegExp(AGENT_MCP_HEADER_NAME_PATTERN);
const REF_VALUE = /^\$\{([A-Za-z_][A-Za-z0-9_]{0,63})\}$/;

/** Claude Code's config for one definition. Refuses what Claude Code would rewrite, and a reference
 *  that `refs` does not hold. */
export function claudeServerConfig(d: McpDefinition, refs: ReadonlySet<string> = new Set()): Record<string, unknown> {
  const slot = (s: McpSlot): string => {
    if ("ref" in s) {
      if (!refs.has(s.ref)) throw new McpRefused("field-unsupported");
      return `\${${s.ref}}`;
    }
    if (s.value.includes("${")) throw new McpRefused("field-unsupported");
    return s.value;
  };
  const map = (m: Record<string, McpSlot> | undefined) => m && Object.fromEntries(Object.entries(m).map(([k, v]) => [k, slot(v)]));
  const s = d.server;
  if (s.transport === "stdio") {
    if (s.cwd !== undefined) throw new McpRefused("field-unsupported");
    for (const v of [s.command, ...(s.args ?? [])]) if (v.includes("${")) throw new McpRefused("field-unsupported");
    return { type: "stdio", command: s.command, args: s.args ?? [], ...(s.env ? { env: map(s.env) } : {}) };
  }
  if (s.url.includes("${")) throw new McpRefused("field-unsupported");
  return { type: s.transport, url: s.url, ...(s.headers ? { headers: map(s.headers) } : {}) };
}

/** A stored map of names to strings as slots, or undefined when it is not one. */
function slots(value: unknown, names: RegExp): Record<string, McpSlot> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const entries = Object.entries(value);
  if (entries.length > AGENT_MCP_MAP_MAX) return undefined;
  const out: Record<string, McpSlot> = {};
  for (const [k, v] of entries) {
    if (!names.test(k) || typeof v !== "string") return undefined;
    const ref = REF_VALUE.exec(v);
    out[k] = ref ? { ref: ref[1]! } : { value: v };
  }
  return out;
}

/** The definition a stored entry was written from, or undefined when it is not one Cotal writes. */
function definitionOf(name: string, e: Record<string, unknown>): McpDefinition | undefined {
  if (e.type === "stdio") {
    const args = e.args;
    if (typeof e.command !== "string" || !Array.isArray(args) || args.length > AGENT_MCP_ARGS_MAX || !args.every((a) => typeof a === "string")) return undefined;
    const env = e.env === undefined ? undefined : slots(e.env, ENV_NAME);
    if (e.env !== undefined && !env) return undefined;
    return { name, server: { transport: "stdio", command: e.command, args: args as string[], ...(env ? { env } : {}) } };
  }
  if (e.type !== "http" && e.type !== "sse") return undefined;
  if (typeof e.url !== "string") return undefined;
  const headers = e.headers === undefined ? undefined : slots(e.headers, HEADER_NAME);
  if (e.headers !== undefined && !headers) return undefined;
  return { name, server: { transport: e.type, url: e.url, ...(headers ? { headers } : {}) } };
}

/** The variables a definition names. */
function referenced(d: McpDefinition): Set<string> {
  const s = d.server;
  const m = s.transport === "stdio" ? s.env : s.headers;
  return new Set(Object.values(m ?? {}).flatMap((slot) => ("ref" in slot ? [slot.ref] : [])));
}

/** How a stored entry fares against the rules of a create now: it passes, it names a variable the
 *  launch does not allow or set (`ref`), or it breaks another rule (`rules`). */
export function storedEntryVerdict(name: string, entry: unknown, refs: ReadonlySet<string>): "passed" | "ref" | "rules" {
  if (!NAME.test(name) || RESERVED.test(name) || typeof entry !== "object" || entry === null || Array.isArray(entry)) return "rules";
  const d = definitionOf(name, entry as Record<string, unknown>);
  if (!d || mcpDefinitionDefect(d)) return "rules";
  const rendered = (allowed: ReadonlySet<string>): string | undefined => {
    try { return canonicalJson(claudeServerConfig(d, allowed)); } catch { return undefined; }
  };
  if (rendered(referenced(d)) !== canonicalJson(entry)) return "rules";
  return rendered(refs) === undefined ? "ref" : "passed";
}
