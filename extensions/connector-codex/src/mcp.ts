/**
 * The cotal_* surface, served by the host ITSELF over a loopback MCP endpoint.
 *
 * Why not app-server `dynamicTools` (the obvious choice, and what this connector did first):
 * a dynamic tool is routed back to *the client that owns the turn*. That works while the host
 * is the only client, but the moment the operator's TUI is attached and types something, the
 * turn belongs to the TUI — which refuses outright ("Dynamic tool calls are not available in
 * TUI yet"). The mesh tools would exist on mesh-driven turns and vanish on human-driven ones.
 *
 * An MCP server has no such split: the **app-server** is the MCP client, so it executes the
 * call itself and no UI client is ever asked to. The same cotal_* tools therefore work
 * identically whether the turn came from a peer message or from someone typing in the TUI.
 *
 * Transport is streamable HTTP on 127.0.0.1 rather than a stdio child, so the tools stay
 * IN THIS PROCESS: one mesh endpoint, one credential, one presence. A stdio MCP server would
 * be a second process that then needs its own channel back here to reach the MeshAgent.
 *
 * The endpoint is loopback-bound and bearer-authenticated with a token minted once per HOST
 * (the endpoint deliberately outlives app-server restarts, so this token does too), handed
 * to the codex child by env var name (`bearer_token_env_var`) so it is never an argv string.
 * Loopback alone is not a boundary on a shared workstation — any local user could otherwise
 * speak as this agent on the mesh — so the token is what guards it, not the bind address.
 *
 * The honest limit: the token lives in the codex child's environment, and managed agents on one
 * machine share a uid. A hostile SIBLING agent that can read that environment could impersonate
 * this one on the mesh. That is the same same-uid boundary the app-server listener has (see
 * app-server.ts), and it is documented rather than claimed away.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest, type ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { currentToolConfig, cotalToolSpecs, DOCS_VERSION, type CotalToolInput, type MeshAgent, type AgentConfig, type ToolResult } from "@cotal-ai/connector-core";
import { MCP_SERVER_NAME } from "./mcp-config.js";

type RegisteredToolHandle = ReturnType<McpServer["registerTool"]>;

export { MCP_TOKEN_ENV, MCP_SERVER_NAME } from "./mcp-config.js";

/** The path the endpoint answers on. */
const MCP_PATH = "/mcp";
/** Concurrent MCP sessions to keep. One live app-server needs exactly one; the cap only bounds
 *  the leak from app-server restarts, which drop their session without a DELETE. */
const MAX_SESSIONS = 8;
/** Cap on one JSON-RPC request body. Tool arguments are small; anything near this is a bug or an
 *  attempt to grow the host's memory with a stolen bearer. */
const MAX_BODY_BYTES = 4 * 1024 * 1024;

export interface CotalMcpEndpoint {
  /** `http://127.0.0.1:<port>/mcp` — what `mcp_servers.cotal.url` points at. */
  url: string;
  /** The bearer token, passed to the child by env var NAME (see {@link MCP_TOKEN_ENV}). */
  token: string;
  close(): Promise<void>;
}

export interface DelegatedToolSpec {
  name: string;
  title: string;
  description: string;
  schema: CotalToolInput;
  annotations?: ToolAnnotations;
}

export interface McpToolDelegate {
  version: string;
  tools: readonly DelegatedToolSpec[];
  watchTools?(onChange: () => void): () => void;
  /** `signal` aborts when the caller cancels. */
  run(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult>;
}

export interface DelegatedCotalMcpEndpoint extends CotalMcpEndpoint {
  setDelegate(next: McpToolDelegate): void;
  /** Number of tool calls currently executing through this endpoint. */
  inFlightCount(): number;
  /** Pause new tool calls until `release()` is invoked, waiting for in-flight calls to settle. */
  enterCutoverGate(): Promise<() => void>;
}

const CODEX_INBOX_DESCRIPTION =
  "Pull and clear quiet-channel ambient waiting for you. In a turn that a person started, this also " +
  "returns the queued automatic messages and clears the ones it returned; in any other turn, " +
  "connector-managed automatic traffic stays queued. In focus mode, normal channel recall is also " +
  "shown read-only. With peek, also shows the queued automatic messages without clearing anything; " +
  "they still arrive at the end of your turn, except one you answer with cotal_dm and its message_id " +
  "as replyTo.";

function toMcpContent(r: ToolResult) {
  const content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[] = [{ type: "text" as const, text: r.text }];
  for (const image of r.images ?? []) content.push({ type: "image" as const, data: image.data, mimeType: image.mimeType });
  return r.isError ? { content, isError: true as const } : { content };
}

function unboundThreadResult(thread: string | undefined): ToolResult {
  return {
    isError: true,
    text: thread
      ? `/new does not replace the managed conversation. Cotal tools belong to managed thread ${thread}. ` +
        `Return to that thread in Codex to use this mesh identity, ` +
        `or spawn a separate Cotal seat for a different conversation.`
      : "Cotal's managed thread is not ready. Retry after the seat finishes starting.",
  };
}

/** Build a delegating tool surface backed by a single {@link MeshAgent}. While a turn runs that the connector did
 *  not start, `personsTurn` returns the signal that aborts when it ends. */
export function buildCodexMcpDelegate(agent: MeshAgent, config: AgentConfig, personsTurn = (): AbortSignal | undefined => undefined): McpToolDelegate {
  const visible = () => cotalToolSpecs(currentToolConfig(agent, config), "codex");
  const byName = new Map(cotalToolSpecs({ ...config, liveRightsAsk: true }, "codex", undefined, undefined, undefined, undefined, true).map((spec) => [spec.name, spec]));
  const tools = () => visible().map((spec): DelegatedToolSpec =>
    spec.name === "cotal_inbox"
      ? { name: spec.name, title: spec.title, description: CODEX_INBOX_DESCRIPTION, schema: spec.schema }
      : { name: spec.name, title: spec.title, description: spec.description, schema: spec.schema, annotations: spec.annotations },
  );
  return {
    version: DOCS_VERSION,
    get tools() { return tools(); },
    watchTools(onChange) {
      agent.on("capabilities-changed", onChange);
      return () => agent.off("capabilities-changed", onChange);
    },
    async run(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult> {
      const spec = byName.get(name);
      if (!spec) return { isError: true, text: `unknown Cotal tool: ${name}` };
      if (name !== "cotal_inbox") return await spec.run(agent, config, args, { signal });
      // The connector hands nothing into a person's turn, so there the agent takes what waits by reading it. A read
      // that outlives the turn clears nothing, because its reply reaches nobody and the next turn brings what waits.
      const turn = personsTurn();
      const ends = [signal, turn].filter((s) => s !== undefined);
      return await spec.run(agent, config, { ...args, scope: turn ? undefined : "pull-only" }, { signal: AbortSignal.any(ends) });
    },
  };
}

/** Constant-time bearer comparison — a length-independent equality check on a secret invites
 *  timing recovery, and this one guards the agent's whole mesh identity. */
function tokenMatches(header: string | undefined, token: string): boolean {
  if (!header?.startsWith("Bearer ")) return false;
  const got = Buffer.from(header.slice(7));
  const want = Buffer.from(token);
  return got.length === want.length && timingSafeEqual(got, want);
}

/** Is this request actually from this machine, addressed to this machine? The `Host` check is
 *  the DNS-rebinding guard: a browser can be steered to a name that resolves to 127.0.0.1, but
 *  it cannot forge the Host header we require, nor attach the bearer token. */
function fromLoopback(req: IncomingMessage, port: number): boolean {
  const remote = req.socket.remoteAddress ?? "";
  const local = remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
  const host = req.headers.host ?? "";
  const expected = [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`];
  return local && expected.includes(host);
}

type LiveMcpSession = {
  transport: StreamableHTTPServerTransport;
  server: McpServer;
  tools: Map<string, RegisteredToolHandle>;
};

function reconcileTools(sessions: Iterable<LiveMcpSession>, specs: readonly DelegatedToolSpec[], register: (server: McpServer, spec: DelegatedToolSpec) => RegisteredToolHandle): void {
  const nextNames = new Set(specs.map((spec) => spec.name));
  for (const session of sessions) {
    for (const [name, handle] of session.tools) {
      if (!nextNames.has(name)) {
        handle.remove();
        session.tools.delete(name);
      }
    }
    for (const spec of specs) {
      if (!session.tools.has(spec.name)) session.tools.set(spec.name, register(session.server, spec));
    }
  }
}

async function readJsonBody(req: IncomingMessage, res: ServerResponse): Promise<{ ok: true; body: unknown } | { ok: false }> {
  if (req.method !== "POST") return { ok: true, body: undefined };
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    const chunk = c as Buffer;
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      res.writeHead(413, { "content-type": "application/json" }).end(JSON.stringify({ error: "payload too large" }));
      req.destroy();
      return { ok: false };
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  try {
    return { ok: true, body: raw ? JSON.parse(raw) : undefined };
  } catch {
    res.writeHead(400, { "content-type": "application/json" }).end(
      JSON.stringify({ jsonrpc: "2.0", error: { code: -32700, message: "parse error" }, id: null }),
    );
    return { ok: false };
  }
}

/**
 * Build and serve the cotal_* tools through a swappable delegate so a resident supervisor keeps
 * the loopback listener, bearer token, and active MCP sessions open across worker swaps.
 */
export async function startDelegatedCotalMcp(
  initialDelegate: McpToolDelegate,
  log: (m: string) => void,
  boundThread: () => string | undefined,
): Promise<DelegatedCotalMcpEndpoint> {
  const token = randomBytes(32).toString("hex");
  let delegate = initialDelegate;
  let inFlight = 0;
  let gate: Promise<void> | undefined;
  let drainWaiters: Array<() => void> = [];

  const notifyDrain = (): void => {
    if (inFlight !== 0 || drainWaiters.length === 0) return;
    const waiters = drainWaiters;
    drainWaiters = [];
    for (const wake of waiters) wake();
  };

  const invoke = async (name: string, args: Record<string, unknown>, meta: Record<string, unknown> | undefined, signal: AbortSignal) => {
    while (gate) await gate;
    const thread = boundThread();
    if (!thread || meta?.threadId !== thread) return toMcpContent(unboundThreadResult(thread));
    inFlight++;
    try {
      return toMcpContent(await delegate.run(name, args, signal));
    } finally {
      inFlight--;
      notifyDrain();
    }
  };

  const registerSpec = (server: McpServer, spec: DelegatedToolSpec): RegisteredToolHandle =>
    server.registerTool(
      spec.name,
      { title: spec.title, description: spec.description, inputSchema: spec.schema, annotations: spec.annotations },
      async (args: Record<string, unknown>, extra) => invoke(spec.name, args, extra._meta, extra.signal),
    );

  const buildSession = (): { server: McpServer; tools: Map<string, RegisteredToolHandle> } => {
    const server = new McpServer({ name: MCP_SERVER_NAME, version: delegate.version });
    const tools = new Map<string, RegisteredToolHandle>();
    for (const spec of delegate.tools) tools.set(spec.name, registerSpec(server, spec));
    return { server, tools };
  };

  const sessions = new Map<string, LiveMcpSession>();
  const refresh = () => reconcileTools(sessions.values(), delegate.tools, registerSpec);
  let stopWatching = delegate.watchTools?.(refresh);
  const drop = (id: string): void => {
    const s = sessions.get(id);
    if (!s) return;
    sessions.delete(id);
    void s.server.close().catch(() => {});
  };

  let port = 0;
  const http: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      if (!fromLoopback(req, port)) { res.writeHead(403).end(); return; }
      if (!tokenMatches(req.headers.authorization, token)) {
        log(`mcp: rejected an unauthenticated ${req.method} — something local is probing the endpoint`);
        res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      if ((req.url ?? "").split("?")[0] !== MCP_PATH) { res.writeHead(404).end(); return; }
      const parsed = await readJsonBody(req, res);
      if (!parsed.ok) return;

      const sid = req.headers["mcp-session-id"];
      const sessionId = Array.isArray(sid) ? sid[0] : sid;
      const existing = sessionId ? sessions.get(sessionId) : undefined;
      if (existing) return existing.transport.handleRequest(req, res, parsed.body);

      if (req.method !== "POST" || !isInitializeRequest(parsed.body)) {
        res.writeHead(400, { "content-type": "application/json" }).end(
          JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "no such MCP session" }, id: null }),
        );
        return;
      }
      const { server, tools } = buildSession();
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id: string) => {
          sessions.set(id, { transport, server, tools });
          while (sessions.size > MAX_SESSIONS) {
            const oldest = sessions.keys().next().value;
            if (oldest === undefined) break;
            log(`mcp: evicting stale session ${oldest}`);
            drop(oldest);
          }
        },
      });
      transport.onclose = () => { if (transport.sessionId) drop(transport.sessionId); };
      await server.connect(transport);
      await transport.handleRequest(req, res, parsed.body);
    })().catch((e) => {
      log(`mcp: request failed: ${(e as Error).message}`);
      if (!res.headersSent) res.writeHead(500).end();
    });
  });

  await new Promise<void>((res, rej) => { http.once("error", rej); http.listen(0, "127.0.0.1", res); });
  const addr = http.address();
  if (!addr || typeof addr === "string") throw new Error("cotal MCP endpoint did not bind a TCP port");
  port = addr.port;
  const url = `http://127.0.0.1:${port}${MCP_PATH}`;
  log(`mcp: serving ${delegate.tools.length} cotal tools on ${url}`);

  return {
    url,
    token,
    inFlightCount: () => inFlight,
    async enterCutoverGate(): Promise<() => void> {
      let release!: () => void;
      gate = new Promise<void>((done) => { release = done; });
      if (inFlight > 0) await new Promise<void>((done) => drainWaiters.push(done));
      let released = false;
      return () => {
        if (released) return;
        released = true;
        gate = undefined;
        release();
      };
    },
    setDelegate(next: McpToolDelegate): void {
      stopWatching?.();
      delegate = next;
      stopWatching = delegate.watchTools?.(refresh);
      refresh();
    },
    async close(): Promise<void> {
      stopWatching?.();
      for (const id of [...sessions.keys()]) drop(id);
      await new Promise<void>((res) => http.close(() => res()));
    },
  };
}

/**
 * Build and serve the cotal_* tools. The returned URL/token go into the codex child's config
 * and env. That token is what keeps other OS users and off-box callers out; it is not a barrier
 * to a same-uid sibling that can read the child's environment (see the header).
 */
export async function startCotalMcp(
  agent: MeshAgent,
  config: AgentConfig,
  log: (m: string) => void,
  boundThread: () => string | undefined,
): Promise<CotalMcpEndpoint> {
  return startDelegatedCotalMcp(buildCodexMcpDelegate(agent, config), log, boundThread);
}
