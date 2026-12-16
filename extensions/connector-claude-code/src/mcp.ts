/**
 * Cotal Claude Code connector — MCP (stdio) server.
 *
 * Turns the Claude Code session that launches it into a first-class Cotal mesh
 * peer: presence + the shared cotal_* tools (from @cotal-ai/connector-core), plus
 * Claude's `claude/channel` push so an idle session wakes the instant a peer
 * message arrives. Identity comes from `COTAL_*` env.
 *
 * stdio transport owns stdout for JSON-RPC — ALL diagnostics go to stderr.
 */
import { randomUUID } from "node:crypto";
import type { Readable, Writable } from "node:stream";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  configFromEnv,
  cotalToolSpecs,
  envFlag,
  hasIdentity,
  prepareInlineDelivery,
  type GatewayConnection,
  briefing,
  controlFromEnv,
  GATEWAY_CONNECTING,
  GATEWAY_LISTENING,
  serveGatewayStdio,
  DOCS_VERSION,
  registerOnceExit,
  type ToolResult,
} from "@cotal-ai/connector-core";
import { homedir } from "node:os";
import { dirname, join, parse } from "node:path";
import { CODE_GATEWAY_TOOLS, createAppHost } from "./app-host.js";
import { readCliRecord } from "./cli-record.js";
import { openWakeFeed } from "./wake-feed.js";
import { openCommandFeed } from "./command-feed.js";
import { endHost, recordHost } from "./once-exit.js";
import { connectNeeds, hosted, markNeeded } from "./sdk-hold.js";
import { startClaudeControlServer, type ClaudeControlServerHandle } from "./claude-control-server.js";
import { createClaudeWorker, connectorVersion, WORKER_API_VERSION } from "./mcp-worker.js";
import { createClaudeSupervisorGuards, type ClaudeNegotiatedCapabilities } from "./seat-guards.js";
import type { ClaudeHandoffState, ClaudeSupervisorSurface, ClaudeWorkerHandle, ClaudeWorkerModule } from "./seat-surface.js";
import { createClaudeSwapCoordinator } from "./seat-swap.js";
import { deriveOwnClaudeAnchor, type LoadedClaudeWorker } from "./worker-loader.js";

/** Mesh selection and approval details for a plain Claude Code session. */
const LOCAL =
  "This is the Cotal server on this computer. It can join this computer's registered meshes, including signed-in remote spaces. " +
  "When the person names a mesh, pass it as space to cotal_connect. Omit space only to use the CLI's default target. " +
  "Do not move .cotal directories or change environment variables to select a conversation's mesh. " +
  "Disconnect an existing connection before choosing another space. Before connecting, replace an unwanted pending name or permissions " +
  "by calling cotal_connect with the new values and no approval_id; never ask the person to approve an unwanted request just to clear it. If a hosted " +
  "Cotal connector is also available, use this one unless the person asks for the hosted one: a " +
  "conversation uses one Cotal path.";

/** What Desktop chat's local server tells the model instead. Desktop chat supplies no native session,
 *  so this server cannot join a signed-in space. */
const DESKTOP =
  "This is the Cotal server on this computer. It joins the person's local Cotal mesh. It cannot join a " +
  "signed-in Cotal space, such as one on Cotal Cloud, from this chat. For a signed-in space, if the cotal " +
  "plugin server is present in this session, use that server. Otherwise, or if the person asks for it, " +
  "use the space's hosted Cotal connector, which the person adds under Settings > Connectors > Add custom connector with the URL " +
  "cotal_connect names. A conversation uses one Cotal path.";

/** How a Claude Code conversation hears messages through its native hooks module. */
const CODE_LISTENING =
  "This plugin's native hooks module delivers Cotal-attributed incoming messages. " +
  'A prompt beginning "Cotal: inline messages" contains complete messages; answer those without fetching them again. ' +
  'A notification beginning "Cotal:" without complete messages names the connection_id; read those with cotal_inbox. ' +
  'A notification beginning "Cotal: the person approved", "Cotal: the person denied" or "Cotal: the approval for connection" reports the person\'s decision on this conversation\'s pending cotal_connect; finish it exactly as that notification says, and after a denial or expiry do not ask again on your own. ' +
  'A notification beginning "Cotal: the mesh refused connection" reports a policy or request failure, not a denial by the person. Read the saved refusal with the name and approval_id it gives; that read makes no new connection request. Show the reason and its available actions, and do not retry the connection automatically. ' +
  "cotal_connect reports whether its incoming-message reader is connected. Where it is not: " +
  GATEWAY_LISTENING;


/** A plain session, one the launcher did not start: a Claude Code session, or Claude Desktop through
 *  its extension (`--desktop`). It serves the gateway surface over stdio with a local host, so a
 *  conversation joins the local mesh only when it calls `cotal_connect`, as an identity of its own.
 *  Nothing reaches a broker before that. */
async function serveLocal(desktop: boolean): Promise<void> {
  // Desktop Chat runs no native hooks module. In Code, the server and native wake reader are
  // children of the same host process, which names their private feed.
  const feed = desktop ? undefined : await openWakeFeed(process.ppid);
  const commands = desktop ? undefined : await openCommandFeed(process.ppid, { warn: (msg) => void process.stderr.write(`[cotal-connector] ${msg}\n`) });
  // A host that runs Claude Code for the person may stop an idle session, so each session this
  // server follows a pending request or holds a connection for is marked until the request ends
  // and the connection closes; the hold the hooks module runs for it lasts that long (`sdk-hold.ts`).
  const holds = !desktop && hosted(process.env);
  const needs = connectNeeds();
  const host = createAppHost({
    cotal: () => readCliRecord(dirname(process.argv[1] ?? "")),
    // Claude Desktop's working directory is not the person's project, so the mesh is found from a
    // directory that is no project: the `cotal use` mesh, else the only one running.
    cwd: desktop ? parse(homedir()).root : process.cwd(),
    env: process.env,
    // The person's decision on a pending request reaches only the native session that asked.
    ...(feed ? { notify: (session, notice) => feed.notifyApproval(session, notice) } : {}),
    ...(feed ? { turn: (session, id, text) => feed.sendTurn(session, id, text) } : {}),
    participate: (connection) => connection.agent.participateInTurns(),
    ...(commands ? { commands } : {}),
    ...(holds ? { following: (session: string, on: boolean) => needs.following(session, on) } : {}),
  });
  feed?.onPrompt(host.promptEvent, host.promptReply);
  feed?.onNative(async (event, proven) => {
    const session = typeof event.session_id === "string" ? event.session_id : undefined;
    const end = session && event.hook_event_name === "SessionEnd" && event.agent_id === undefined && (proven || !host.hasProvenBinding(session)) ? session : undefined;
    await host.nativeEvent(event, proven);
    // A session's end closes its connection and drops its request inside the host, so its hold ends too.
    if (holds && end) {
      markNeeded(end, "connection", false);
      markNeeded(end, "request", false);
    }
  });
  let rearm: (connection?: GatewayConnection, fireNow?: boolean) => void = () => {};
  const gateway: typeof host = holds ? {
    ...host,
    // The host's request ends inside its open (app-host.ts stopWatch), before the connection is
    // known here, so the need is carried across that step.
    open: (...args) => needs.open(() => host.open(...args), (connection) => host.sessionFor(connection.id)),
    async close(account, id) {
      const session = host.sessionFor(id);
      try { return await host.close(account, id); }
      finally { if (session) markNeeded(session, "connection", false); }
    },
  } : host;
  const served = await serveGatewayStdio(gateway, {
    source: "claude-local",
    connectContext: !desktop,
    space: !desktop,
    // A signed-in Code conversation asks for its own grant and calls with it; see the host.
    ...(desktop ? {} : { tools: CODE_GATEWAY_TOOLS, selection: true }),
    ...(feed
      ? {
          instructions: `${GATEWAY_CONNECTING} ${LOCAL} ${CODE_LISTENING}`,
          // The decision notice names the approval_id the conversation finishes with.
          approvalResume: true,
          wake: {
            signal(c, preview) {
              const session = host.sessionFor(c.id);
              if (session && feed.supportsInline(session)) {
                // A prior handoff rearms this connection when it settles. Never turn a second
                // short arrival into a competing inbox notification while that handoff is open.
                if (feed.inlinePending(session)) return true;
                const batch = prepareInlineDelivery(c.agent, {
                  connectionId: c.id,
                  fits: (payload) => feed.fitsInline(c.id, session, payload),
                });
                if (batch) {
                  if (feed.sendInline(c.id, session, batch, (delivered) => queueMicrotask(() => rearm(c, delivered)), () => queueMicrotask(() => rearm(c)))) return true;
                  batch.settle(false);
                }
              }
              return feed.send(c.id, preview, session);
            },
            attach(rewake) {
              rearm = rewake;
              feed.onReader(() => rewake());
            },
            inboxNotice(c) {
              const session = host.sessionFor(c.id);
              return !session || !feed.supportsInline(session);
            },
            listening(c) {
              const session = host.sessionFor(c.id);
              if (!session || !feed.watched(session))
                return "Automatic incoming messages are unavailable in this session. Check that the Cotal plugin and its native hooks module are enabled; call cotal_wait to listen.";
              const reader = feed.supportsInline(session)
                ? "The Cotal incoming-message reader is connected with complete short-message delivery. New messages can start a turn, subject to Claude's Stop and organization policies."
                : "The Cotal incoming-message reader is connected in notification-only mode. Read messages with cotal_inbox; reload the Cotal plugin to enable complete short-message delivery.";
              return reader;
            },
          },
        }
      : { instructions: `${GATEWAY_CONNECTING} ${DESKTOP} ${GATEWAY_LISTENING}` }),
  });
  let ending: Promise<void> | undefined;
  const end = () =>
    (ending ??= host
      .closeAll()
      .then(() => served.close())
      .finally(() => {
        feed?.close();
        commands?.close();
        process.exit(0);
      }));
  process.stdin.on("end", end);
  process.on("SIGINT", end);
  process.on("SIGTERM", end);
}

async function main(): Promise<void> {
  // No identity → this is a plain `claude`, not a launcher-spawned agent. It stays
  // off the mesh until the conversation calls `cotal_connect`, so an installed
  // plugin can't make the operator's own sessions join as stray peers.
  if (!hasIdentity()) {
    process.stderr.write("[cotal-connector] no COTAL_NAME — not a managed session; serving cotal_connect for this computer's meshes\n");
    await serveLocal(process.argv.includes("--desktop"));
    return;
  }
  // A once seat's process is `claude`, and this server is its child, so ending this process does not
  // end the seat. Its parent is recorded first, before anything can change it, and the once exit ends
  // that parent while it is still the same process, or declines.
  const host = recordHost(process.env);
  registerOnceExit(() => endHost(host));
  const session = await serveClaudeSession({
    env: process.env,
    input: process.stdin,
    output: process.stdout,
    fatalBind: true,
    onShutdown: (code) => process.exit(code),
    claudePid: process.ppid,
  });
  const stop = () => void session.close().finally(() => process.exit(0));
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

/** One managed session: its launch env (read only from here) and its MCP stream pair. */
export interface ClaudeSessionOptions {
  env: NodeJS.ProcessEnv;
  input: Readable;
  output: Writable;
  /** Exit the process when the control socket cannot be bound. A host serving several sessions
   *  leaves it off, and the call rejects instead. */
  fatalBind?: boolean;
  /** A shutdown frame or the end or closure of `input` ended the session. Called once after teardown;
   *  `code` is 1 if teardown failed, or the requested exit code otherwise. */
  onShutdown?: (code: number) => void;
  /** The Claude Code process this session's server runs under. Set, the session serves that
   *  process's command socket for its command mod. A host serving several sessions leaves it unset. */
  claudePid?: number;
}

export interface ClaudeSession {
  name: string;
  /** Leave the mesh and stop serving. Idempotent; may reject if teardown fails.
   *  The streams stay open; the caller owns them. */
  close(): Promise<void>;
}

/** Serve one managed Claude Code session over `input`/`output`. Every per-session object lives in
 *  the call, so one process can serve several sessions. A startup failure closes what was started
 *  before the call rejects. */
export async function serveClaudeSession(opts: ClaudeSessionOptions): Promise<ClaudeSession> {
  let close: (() => Promise<void>) | undefined;
  try {
    return await startSession(opts, (c) => (close = c));
  } catch (e) {
    await close?.();
    throw e;
  }
}

/** Local control plane for the lifecycle hooks (presence + message injection) and the manager's
 *  cooperative shutdown. The SOCKET PATH comes from the launch env; the KEY and exchange version
 *  come from the launch-material file that env points at, which is also where the hooks read them,
 *  or from COTAL_CONTROL_KEY and COTAL_CONTROL_VERSION in a session driven by hand. The hooks are
 *  what advance presence and inject peer messages, so a session without the endpoint is refused,
 *  naming it, rather than served with an unauthenticated (or no) control plane. */
function requireControl(env: NodeJS.ProcessEnv): NonNullable<ReturnType<typeof controlFromEnv>> {
  const control = controlFromEnv(env);
  if (!control) {
    throw new Error(
      "no control endpoint for the lifecycle hooks: set COTAL_CONTROL_SOCKET to a socket path in a private directory, COTAL_CONTROL_KEY to a random secret and COTAL_CONTROL_VERSION to 1",
    );
  }
  return control;
}

function toolResultContent(r: ToolResult) {
  const content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[] = [{ type: "text" as const, text: r.text }];
  if (r.structured) content.push({ type: "text" as const, text: JSON.stringify(r.structured) });
  for (const image of r.images ?? []) content.push({ type: "image" as const, data: image.data, mimeType: image.mimeType });
  const structured = r.structured ? { structuredContent: r.structured } : {};
  return r.isError ? { content, ...structured, isError: true as const } : { content, ...structured };
}

function createToolCutoverGate() {
  let active = 0;
  let gate: Promise<void> | undefined;
  let drainResolvers: Array<() => void> = [];
  return {
    async run<T>(fn: () => Promise<T>): Promise<T> {
      while (gate) await gate;
      active++;
      try { return await fn(); }
      finally {
        active--;
        if (active === 0 && drainResolvers.length > 0) {
          const list = drainResolvers;
          drainResolvers = [];
          for (const done of list) done();
        }
      }
    },
    async enter(): Promise<() => void> {
      let release!: () => void;
      gate = new Promise<void>((done) => { release = done; });
      if (active > 0) await new Promise<void>((done) => { drainResolvers.push(done); });
      return () => { gate = undefined; release(); };
    },
  };
}

async function startSession(
  opts: ClaudeSessionOptions,
  setClose: (close: () => Promise<void>) => void,
): Promise<ClaudeSession> {
  const env = { ...opts.env };
  if (opts.input.readableEnded || opts.input.destroyed)
    throw new Error("hosted MCP input is already ended or destroyed");

  const config = configFromEnv(env);
  config.connector = "claude";
  const channelFlag = envFlag(env, "COTAL_CHANNEL");
  const warn = (msg: string): void => void process.stderr.write(`[cotal-connector] ${msg}\n`);
  const control = requireControl(env);
  const anchor = deriveOwnClaudeAnchor(import.meta.dirname);
  const stageRoot = join(dirname(control.path), "workers");
  const guards = createClaudeSupervisorGuards();
  const toolGate = createToolCutoverGate();

  let negotiated: ClaudeNegotiatedCapabilities = { claudeChannel: channelFlag ?? false };
  let controlHandle: ClaudeControlServerHandle | undefined;
  let mcp: McpServer | undefined;
  let stopping: Promise<void> | undefined;
  let shuttingDown = false;

  const initialMod: ClaudeWorkerModule = { WORKER_API_VERSION, connectorVersion, createClaudeWorker };
  let activeLoaded: LoadedClaudeWorker | undefined = { mod: initialMod, stageDir: undefined, sha256: undefined, cleanup: () => {} };
  let activeWorkerId = 1;
  let swap: ReturnType<typeof createClaudeSwapCoordinator> | undefined;

  const makeSurface = (workerId: number): ClaudeSupervisorSurface => ({
    workerId,
    env,
    config,
    negotiated,
    claudePid: opts.claudePid,
    bindPermission: (onResolve) => guards.bindPermission(workerId, randomUUID(), onResolve),
    notifyChannel: (params) => mcp ? mcp.server.notification({ method: "notifications/claude/channel", params }) : Promise.resolve(),
    warn,
    onLatchCleared: () => swap?.onLatchCleared(),
  });

  guards.activateWorker(activeWorkerId);
  let activeWorker: ClaudeWorkerHandle = initialMod.createClaudeWorker(makeSurface(activeWorkerId));

  const onInputClose = () => shutdown();
  const close = (): Promise<void> =>
    (stopping ??= (async () => {
      opts.input.off("end", onInputClose);
      opts.input.off("close", onInputClose);
      swap?.cleanup();
      controlHandle?.close();
      guards.retireWorker(activeWorkerId);
      try {
        await activeWorker.close();
      } finally {
        activeLoaded?.cleanup();
        await mcp?.close().catch(() => {});
      }
    })());
  const shutdown = (code = 0): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    void close().then(
      () => opts.onShutdown?.(code),
      (e) => {
        process.stderr.write(`[cotal-connector] session shutdown failed: ${String(e)}\n`);
        opts.onShutdown?.(1);
      },
    );
  };
  setClose(close);

  swap = createClaudeSwapCoordinator({
    anchor,
    stageRoot,
    guards,
    negotiated: () => negotiated,
    enterToolGate: () => toolGate.enter(),
    drainHooks: () => controlHandle?.drainHooks() ?? Promise.resolve(),
    inFlightHookCount: () => controlHandle?.inFlightHookCount() ?? 0,
    getWorker: () => activeWorker,
    getWorkerId: () => activeWorkerId,
    getLoaded: () => activeLoaded,
    instantiate: (mod, workerId, handoff: ClaudeHandoffState) => mod.createClaudeWorker(makeSurface(workerId), handoff),
    commitWorker: (worker, workerId, loaded) => {
      activeWorker = worker;
      activeWorkerId = workerId;
      activeLoaded = loaded;
    },
    isStopping: () => shuttingDown || stopping !== undefined,
    warn,
  });

  controlHandle = startClaudeControlServer(control, {
    guards,
    fatalBind: opts.fatalBind ?? false,
    getWorker: () => activeWorker,
    onShutdown: () => void shutdown(),
    onUpgradeConnector: (frame) => swap!.handleUpgrade(frame),
    onHookSettled: () => swap?.onLatchCleared(),
  });
  await new Promise<void>((resolve, reject) => {
    controlHandle!.server.once("listening", resolve);
    controlHandle!.server.once("error", reject);
  });
  if (opts.input.readableEnded || opts.input.destroyed)
    throw new Error("hosted MCP input ended before startup completed");

  await activeWorker.start();

  const server = new McpServer(
    { name: "cotal", version: DOCS_VERSION },
    {
      capabilities: { experimental: { "claude/channel": {} } },
      instructions: briefing(config, "claude-code"),
    },
  );
  mcp = server;
  for (const spec of cotalToolSpecs(config, "claude-code", env)) {
    server.registerTool(
      spec.name,
      { title: spec.title, description: spec.description, inputSchema: spec.schema, annotations: spec.annotations },
      async (args: Record<string, unknown>) => toolResultContent(await toolGate.run(() => activeWorker.callTool(spec.name, args))),
    );
  }

  opts.input.once("end", onInputClose);
  opts.input.once("close", onInputClose);

  server.server.oninitialized = () => {
    const clientCaps = server.server.getClientCapabilities();
    const channelActive =
      channelFlag ?? Boolean((clientCaps?.experimental as Record<string, unknown> | undefined)?.["claude/channel"]);
    negotiated = Object.freeze({ claudeChannel: channelActive });
    activeWorker.setChannelActive(channelActive);
    process.stderr.write(
      `[cotal-connector] client capabilities: ${JSON.stringify(clientCaps ?? {})} → channel ${channelActive ? "ACTIVE" : "off"}\n`,
    );
  };

  const transport = new StdioServerTransport(opts.input, opts.output);
  await server.connect(transport);

  process.stderr.write(
    `[cotal-connector] MCP ready (stdio) — space="${config.space}" name="${config.name}"${config.role ? ` role="${config.role}"` : ""}\n`,
  );
  return { name: config.name, close };
}

/**
 * Serve this process as a seat: {@link main} plus the one fatal handler a process entry owes its
 * operator.
 *
 * Exported because `dist/seat.cjs` is the entry Claude Code launches, and it loads this bundle to
 * get the compile cache in front of the compile (see `@cotal-ai/connector-core/seat-cache`). Loaded
 * that way the bundle is not the main module, so the guard below cannot start it and the entry calls
 * this instead. Both paths run the same body.
 */
export async function runClaudeSeat(): Promise<void> {
  try {
    await main();
  } catch (e) {
    process.stderr.write(`[cotal-connector] fatal: ${(e as Error).stack ?? String(e)}\n`);
    process.exit(1);
  }
}

// The bundle is CommonJS: required by a host it only exports. Run from source (`tsx src/mcp.ts`)
// it is an ES module, where `require` is undefined, and serves as before. `node dist/mcp.cjs`
// remains a working seat launch for a config written before `dist/seat.cjs` existed; it just pays
// the compile every time.
if (typeof require === "undefined" || require.main === module) void runClaudeSeat();
