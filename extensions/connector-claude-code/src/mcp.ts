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
import { realpathSync } from "node:fs";
import type { Readable, Writable } from "node:stream";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  ApprovalRequired,
  configFromEnv,
  envFlag,
  eventPlaneArmed,
  hasIdentity,
  MeshAgent,
  prepareInlineDelivery,
  type GatewayConnection,
  startControlServer,
  registerCotalTools,
  briefing,
  orientationCard,
  controlFromEnv,
  GATEWAY_CONNECTING,
  GATEWAY_LISTENING,
  NATIVE_GATEWAY_TOOLS,
  serveGatewayStdio,
  DOCS_VERSION,
  registerOnceExit,
} from "@cotal-ai/connector-core";
import { homedir } from "node:os";
import { dirname, parse } from "node:path";
import { createClaudeHandle, createWakePolicy, type ClaudeHooks, type WakePolicy } from "./hooks.js";
import { createClaudePrompts, launchedSessionHooks } from "./prompts.js";
import { CLAUDE_RESOLVED_BIN_ENV, claudeNaming } from "./naming.js";
import { listClaudeModels } from "./models.js";
import { createClaudeEventPlane, type ClaudeEventHolder, type ClaudeEventPlane } from "./claude-events.js";
import { createAppHost } from "./app-host.js";
import { readCliRecord } from "./cli-record.js";
import { openWakeFeed } from "./wake-feed.js";
import { openCommandFeed, type CommandFeed } from "./command-feed.js";
import type { ModCompaction, ModDelta } from "./command-frames.js";
import { claudeCommands, commandTurns } from "./commands.js";
import { TURN_IMAGES_ENV } from "./turn-images.js";
import { endHost, recordHost } from "./once-exit.js";
import { holdAdvice, holdCommand, hosted, markNeeded } from "./sdk-hold.js";
import { claudeForkSource, type ClaudeTurnState } from "./fork-source.js";
import { claudeLocalStore } from "./saved-session-record.js";
import { processRuntime } from "@cotal-ai/core";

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
  // server follows a pending request or holds a connection for is marked for the Stop hook until
  // the request ends and the connection closes (`sdk-hold.ts`).
  const holds = !desktop && hosted(process.env);
  const holdFor = (session: string) => holdAdvice(holdCommand(process.execPath, process.argv[1] ?? "", session));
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
    ...(holds ? { following: (session: string, on: boolean) => markNeeded(session, "request", on) } : {}),
  });
  feed?.onNative((event) => host.nativeEvent(event));
  let rearm: (connection?: GatewayConnection, fireNow?: boolean) => void = () => {};
  const gateway: typeof host = holds ? {
    ...host,
    async open(...args) {
      let connection: GatewayConnection;
      try { connection = await host.open(...args); }
      catch (e) {
        // The person may take hours to decide, and only this process hears the decision.
        const session = e instanceof ApprovalRequired ? host.awaiting(e.pending.approval.id) : undefined;
        if (!(e instanceof ApprovalRequired) || !session) throw e;
        throw new ApprovalRequired(e.pending, e.space, [e.reason, holdFor(session)].filter(Boolean).join("\n"));
      }
      const session = host.sessionFor(connection.id);
      if (session) markNeeded(session, "connection", true);
      return connection;
    },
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
    ...(desktop ? {} : { tools: NATIVE_GATEWAY_TOOLS, selection: true }),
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
              return holds ? `${reader}\n${holdFor(session)}` : reader;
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

async function startSession(
  opts: ClaudeSessionOptions,
  setClose: (close: () => Promise<void>) => void,
): Promise<ClaudeSession> {
  const env = { ...opts.env };
  if (opts.input.readableEnded || opts.input.destroyed)
    throw new Error("hosted MCP input is already ended or destroyed");
  /** Publishes this session's activity as AG-UI events on `events.<owner>.<actor>` — set below
   *  when launch policy arms it. Personal native connections use the same recorder through the
   *  app host, with a boundary captured when that conversation connects. */
  let events: ClaudeEventHolder | undefined;

  /** The `claude/channel` push side — set below once the MCP server exists. */
  let wake: WakePolicy | undefined;

  /** Claude Code lifecycle events → presence + (on inject-capable events) queued peer messages.
   *  Read `events` and `wake` lazily: they are assigned after this handler is built. `onReply` is
   *  the commit half — an injected batch is acked only once its reply is confirmed delivered. */
  const claude = createClaudeHandle({
    env,
    events: () => events,
    surfaced: (items) => wake?.surfaced(items),
    // Read lazily too: `agent` and `config` are built below. Unbound, there is no card to hand over yet.
    orientation: async () => (agent.connected ? orientationCard(agent, config, "claude-code", env) : undefined),
    idle: () => turns.idle(),
  });

  const config = configFromEnv(env);
  config.connector = "claude"; // advertise the host harness on our AgentCard (meta.connector)
  // Parsed here, not in the handshake handler that applies it: the SDK routes a throw from that
  // handler to its error hook and the session would run on with the flag unread.
  const channelFlag = envFlag(env, "COTAL_CHANNEL");
  // One process may host several sessions, so its own directory is not a session's: the card's
  // directory comes from that session's SessionStart hook instead.
  const warn = (msg: string): void => void process.stderr.write(`[cotal-connector] ${msg}\n`);
  // The command mod's socket opens below, once the session's teardown is in place.
  const commands = sessionCommands(env, claude, () => agent, warn, () => events !== undefined, () => plane?.openTurn());
  const agent: MeshAgent = new MeshAgent(config, env, {
    withholdProcessCwd: true,
    onceClaimBound: true,
    commands: commands.dispatcher,
    naming: claudeNaming(env, config.model),
  });
  const turns = commandTurns(agent);
  const plane = eventPlaneArmed(config, env) ? createClaudeEventPlane(agent, config, env) : undefined;
  events = plane?.events;
  // Claude's tool permissions, answerable on the agent's own `agent` endpoint while Claude's dialog
  // stays open. The desk exists once the agent serves that endpoint.
  const prompts = createClaudePrompts({ desk: () => agent.prompts, warn });
  const hooks = launchedSessionHooks(prompts, claude, warn);

  const control = requireControl(env);
  // Defined before the server so it can be the cooperative-shutdown handler; only ever CALLED after
  // `controlServer` is assigned (on a signal or an authed `{op:"shutdown"}`), so the forward ref is safe.
  // `wake` is likewise assigned later, so a shutdown frame arriving before the MCP server exists
  // reads `undefined`.
  let controlServer: ReturnType<typeof startControlServer> | undefined;
  let mcp: McpServer | undefined;
  let stopping: Promise<void> | undefined;
  let shuttingDown = false;
  const onInputClose = () => shutdown();
  const close = (): Promise<void> =>
    (stopping ??= (async () => {
      opts.input.off("end", onInputClose);
      opts.input.off("close", onInputClose);
      prompts.sessionEnd();
      plane?.stop();
      try {
        controlServer?.close();
      } catch {
        /* ignore */
      }
      commands.close();
      wake?.stop();
      try {
        await events?.close();
        await agent.stop();
      } finally {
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
  await commands.open(opts.claudePid, plane && { deltas: (list) => plane.deltas(list), compaction: (edge) => plane.compaction(edge), lost: () => plane.feedLost() });
  controlServer = startControlServer(
    agent,
    control,
    hooks.handle,
    {
      fatalBind: opts.fatalBind ?? false, onShutdown: () => void shutdown(), onReply: hooks.onReply,
      // A live seat can be forked into a new one through the Manager (fork-source.ts).
      ...(process.platform === "linux" && opts.claudePid !== undefined && { onForkSource: forkSource(env, commands, config.lifecycleUid) }),
    },
  );
  await new Promise<void>((resolve, reject) => {
    controlServer!.once("listening", resolve);
    controlServer!.once("error", reject);
  });
  if (opts.input.readableEnded || opts.input.destroyed)
    throw new Error("hosted MCP input ended before startup completed");
  agent.start(); // custody is claimed before background broker connect, after control bind

  const server = new McpServer(
    // The Cotal release this process loaded, the same value cotal_orientation reports.
    { name: "cotal", version: DOCS_VERSION },
    {
      // `claude/channel` makes this MCP server a Claude Code *channel*: peer
      // messages can be pushed straight into the session (waking it if idle).
      capabilities: { experimental: { "claude/channel": {} } },
      instructions: briefing(config, "claude-code"),
    },
  );

  mcp = server;
  registerCotalTools(server, agent, config, "claude-code", env, claude.inboxDeliveryNote);

  // The wake policy owns every `claude/channel` push (arriving messages + the Stop→idle flush).
  // It stays inert until the handshake below confirms the client speaks claude/channel.
  wake = createWakePolicy(
    agent,
    (params) => server.server.notification({ method: "notifications/claude/channel", params }),
    (msg) => process.stderr.write(`[cotal-connector] ${msg}\n`),
  );

  // A client ends a stdio session by closing our stdin, and so does a harness that dies. The mesh
  // connection would keep this process alive past it, heartbeating a presence no session backs,
  // which every peer's roster reads as a live agent (#544).
  opts.input.once("end", onInputClose);
  opts.input.once("close", onInputClose);

  // Is this session consuming us as a channel? Decided once the client finishes the handshake,
  // after its `initialize` has carried its capabilities: `connect()` resolves as soon as stdio is
  // attached, before any client message has been read. The handlers registered above no-op until then.
  server.server.oninitialized = () => {
    const clientCaps = server.server.getClientCapabilities();
    const channelActive =
      channelFlag ?? Boolean((clientCaps?.experimental as Record<string, unknown> | undefined)?.["claude/channel"]);
    wake?.setChannelActive(channelActive);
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

/** A session's command mod: the dispatcher its agent serves, and the mod's socket behind it, which
 *  `open` opens for the named Claude Code process. With none named, the dispatcher refuses. */
function sessionCommands(env: NodeJS.ProcessEnv, claude: Pick<ClaudeHooks, "interrupting">, agent: () => MeshAgent, warn: (msg: string) => void, publishes: () => boolean,
  openTurn: ClaudeEventPlane["openTurn"]) {
  let feed: CommandFeed | undefined;
  return {
    dispatcher: claudeCommands({
      feed: () => feed, interrupting: () => claude.interrupting(agent()), warn, publishes,
      steer: { armed: publishes, openTurn },
      imageDir: env[TURN_IMAGES_ENV] || undefined, onStop: (stop) => agent().once("stopping", stop),
      models: {
        catalog: () => listClaudeModels({ resolvedBinaries: { claude: env[CLAUDE_RESOLVED_BIN_ENV]?.trim() || "claude" } }),
        launchEffort: env.COTAL_VARIANT || undefined,
      },
    }),
    /** Serve the command socket of the Claude Code process `claudePid`, and, given a sink, ask its
     *  mod to relay the reply text the session streams and the compactions it runs. */
    async open(claudePid: number | undefined, sinks?: { deltas(list: ModDelta[]): void; compaction(edge: ModCompaction): void; lost(): void }): Promise<void> {
      if (claudePid === undefined) return;
      feed = await openCommandFeed(claudePid, { warn });
      if (sinks) feed.stream(sinks.deltas, sinks.compaction, sinks.lost);
    },
    close: (): void => feed?.close(),
    /** The command mod's report of the session, or undefined when no mod answers within 5 s. */
    async state(): Promise<ClaudeTurnState | undefined> {
      if (!feed || feed.unsupported() !== undefined) return undefined;
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<undefined>((resolve) => { timer = setTimeout(resolve, 5_000, undefined); });
      try {
        const answer = await Promise.race([feed.request({ op: "state" }), late]);
        return answer?.op === "state" ? { running: answer.running, turns: answer.turns, session: answer.session } : undefined;
      } catch {
        return undefined;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

/** The live fork source of a seat the Manager launched: its directory is the one Claude Code runs in. */
function forkSource(env: NodeJS.ProcessEnv, commands: { state(): Promise<ClaudeTurnState | undefined> }, lifecycleUid: string | undefined) {
  const directory = realpathSync(process.cwd());
  return claudeForkSource({
    directory,
    store: () => claudeLocalStore(directory, env),
    state: () => commands.state(),
    runtimeId: () => processRuntime(lifecycleUid).id,
  });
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
