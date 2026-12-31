import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { JcodeClient } from "@1jehuang/jcode-sdk";
import type { NativeMcpConnection, NativeMcpTransport, NativeRows } from "@cotal-ai/core";
import type { NativeReadPage, NativeReadQuery } from "@cotal-ai/connector-core";

interface McpReadyRecord {
  readonly toolCount: number;
  readonly failedServers: ReadonlySet<string>;
}

interface ClientMcpState {
  readonly ready: Map<string, McpReadyRecord>;
  readonly startupServers: Map<string, ReadonlySet<string>>;
  readonly listeners: Set<(sessionId: string) => void>;
  listening: boolean;
}

interface ParsedServer {
  readonly name: string;
  readonly title: string;
  readonly transport: NativeMcpTransport;
  readonly enabled: boolean;
}

const TITLE_MAX = 120;
const states = new WeakMap<object, ClientMcpState>();

function stateFor(client: object): ClientMcpState {
  let state = states.get(client);
  if (!state) {
    state = { ready: new Map(), startupServers: new Map(), listeners: new Set(), listening: false };
    states.set(client, state);
  }
  return state;
}

function parseReadyFrame(frame: unknown): { sessionId: string; record: McpReadyRecord } | undefined {
  if (!frame || typeof frame !== "object") return undefined;
  const raw = frame as Record<string, unknown>;
  if (raw.ev !== "mcp_ready" || typeof raw.session_id !== "string" || !raw.session_id) return undefined;
  if (typeof raw.tool_count !== "number" || !Number.isSafeInteger(raw.tool_count) || raw.tool_count < 0) return undefined;
  if (!Array.isArray(raw.failed_servers) || !raw.failed_servers.every((s) => typeof s === "string")) return undefined;
  return {
    sessionId: raw.session_id,
    record: { toolCount: raw.tool_count, failedServers: new Set(raw.failed_servers as string[]) },
  };
}

/** Attach an idempotent `mcp_ready` observer to `client` before or after session attachment. */
export function recordMcpReadyEvents(
  client: { on?: JcodeClient["on"] },
  onReady?: (sessionId: string) => void,
): void {
  const state = stateFor(client);
  if (onReady) state.listeners.add(onReady);
  if (state.listening || typeof client.on !== "function") return;
  state.listening = true;
  client.on("mcp_ready" as Parameters<JcodeClient["on"]>[0], (event: unknown) => {
    const parsed = parseReadyFrame(event);
    if (!parsed) return;
    state.ready.set(parsed.sessionId, parsed.record);
    for (const listener of state.listeners) listener(parsed.sessionId);
  });
}

/** Snapshot the enabled runnable servers present in `home/mcp.json` when `sessionId` starts on `client`. */
export function noteMcpSessionServers(client: object, sessionId: string, home: string, oneLine: (text: unknown, max: number) => string | undefined): void {
  const state = stateFor(client);
  if (state.startupServers.has(sessionId)) return;
  try {
    const enabled = parseMcpConfigFile(home, oneLine).filter((s) => s.enabled).map((s) => s.name);
    state.startupServers.set(sessionId, new Set(enabled));
  } catch {
    // A malformed file will fail the explicit MCP read itself as unavailable.
  }
}

function classifyTransport(cfg: Record<string, unknown>): NativeMcpTransport | undefined {
  if (cfg.type !== undefined && typeof cfg.type !== "string") throw new Error("Jcode MCP entry has a non-string type");
  if (cfg.command !== undefined && typeof cfg.command !== "string") throw new Error("Jcode MCP entry has a non-string command");
  if (cfg.url !== undefined && typeof cfg.url !== "string") throw new Error("Jcode MCP entry has a non-string url");
  const rawType = typeof cfg.type === "string" ? cfg.type.trim().toLowerCase() : "";
  const hasCommand = typeof cfg.command === "string" && cfg.command.trim() !== "";
  const hasUrl = typeof cfg.url === "string" && cfg.url.trim() !== "";
  if ((rawType === "" || rawType === "stdio") && hasCommand) return "stdio";
  if ((rawType === "http" || rawType === "streamable-http" || rawType === "streamable_http" || rawType === "streamablehttp") && hasUrl) return "http";
  if (rawType === "sse" && hasUrl) return "sse";
  if (rawType === "" && !hasCommand && hasUrl) return "http";
  return undefined;
}

function parseMcpConfigFile(home: string, oneLine: (text: unknown, max: number) => string | undefined): ParsedServer[] {
  const path = join(home, "mcp.json");
  if (!existsSync(path)) return [];
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Jcode MCP config is not an object");
  const root = parsed as Record<string, unknown>;
  if (root.servers !== undefined && root.mcpServers !== undefined) throw new Error("Jcode MCP config defines duplicate server maps");
  const rawMap = root.servers ?? root.mcpServers;
  if (rawMap === undefined) return [];
  if (!rawMap || typeof rawMap !== "object" || Array.isArray(rawMap)) throw new Error("Jcode MCP server map is not an object");
  const servers: ParsedServer[] = [];
  for (const [name, entry] of Object.entries(rawMap as Record<string, unknown>)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error("Jcode MCP entry is not an object");
    const title = oneLine(name, TITLE_MAX);
    if (!title) throw new Error("Jcode MCP entry has an empty server name");
    const cfg = entry as Record<string, unknown>;
    if (cfg.disabled !== undefined && typeof cfg.disabled !== "boolean") throw new Error("Jcode MCP disabled flag is not boolean");
    if (cfg.enabled !== undefined && typeof cfg.enabled !== "boolean") throw new Error("Jcode MCP enabled flag is not boolean");
    const transport = classifyTransport(cfg);
    if (!transport) continue;
    const enabled = typeof cfg.disabled === "boolean" ? !cfg.disabled : (cfg.enabled ?? true);
    servers.push({ name, title, transport, enabled });
  }
  return servers;
}

function connectionOf(
  server: ParsedServer,
  opts: { ready?: McpReadyRecord; startup?: ReadonlySet<string>; supportsMcpReady: boolean; connectedStartupCount: number; cotalMcpTools?: number },
): { connection: NativeMcpConnection; tools?: number } {
  if (!server.enabled) return { connection: "disabled" };
  const inStartup = opts.startup ? opts.startup.has(server.name) : true;
  if (opts.ready) {
    if (!inStartup) return { connection: "unknown" };
    if (opts.ready.failedServers.has(server.name)) return { connection: "failed" };
    const tools = opts.connectedStartupCount === 1 || opts.ready.toolCount === 0 ? opts.ready.toolCount : undefined;
    return { connection: "connected", ...(tools !== undefined ? { tools } : {}) };
  }
  if (opts.supportsMcpReady) return { connection: inStartup ? "connecting" : "unknown" };
  if (server.name === "cotal" && typeof opts.cotalMcpTools === "number" && opts.cotalMcpTools >= 0) {
    return { connection: "connected", tools: opts.cotalMcpTools };
  }
  return { connection: "unknown" };
}

/** Read one closed `mcp` page for the seat's private `home` and current attached session. */
export function readJcodeMcpPage(opts: {
  query: NativeReadQuery;
  client: Pick<JcodeClient, "supports">;
  sessionId: string;
  home: string;
  cotalMcpTools?: number;
  idOf: (...parts: string[]) => string;
  oneLine: (text: unknown, max: number) => string | undefined;
  compare: (a: string, b: string) => number;
  digest: (value: unknown) => string;
  page: (query: NativeReadQuery, snapshot: string, rows: readonly NativeRows["mcp"][]) => NativeReadPage;
}): NativeReadPage {
  const { query, client, sessionId, home, cotalMcpTools, idOf, oneLine, compare, digest, page } = opts;
  const servers = parseMcpConfigFile(home, oneLine);
  const state = stateFor(client);
  const ready = state.ready.get(sessionId);
  const startup = state.startupServers.get(sessionId);
  const supportsMcpReady = typeof client.supports === "function" && client.supports("mcp_ready");
  const connectedStartupCount = ready
    ? servers.filter((s) => s.enabled && (startup ? startup.has(s.name) : true) && !ready.failedServers.has(s.name)).length
    : 0;
  const rows: NativeRows["mcp"][] = servers.map((server) => {
    const status = connectionOf(server, { ready, startup, supportsMcpReady, connectedStartupCount, cotalMcpTools });
    return {
      id: idOf("mcp", server.name),
      title: server.title,
      scope: "managed",
      actions: [],
      origin: "configured",
      transport: server.transport,
      connection: status.connection,
      enabled: server.enabled,
      ...(status.tools !== undefined ? { tools: status.tools } : {}),
    };
  });
  rows.sort((a, b) => compare(a.title, b.title) || compare(a.id, b.id));
  return page(query, digest(rows), rows);
}
