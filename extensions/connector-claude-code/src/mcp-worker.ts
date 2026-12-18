import { realpathSync } from "node:fs";
import { processRuntime } from "@cotal-ai/core";
import {
  connectorVersion,
  cotalToolSpecs,
  eventPlaneArmed,
  MeshAgent,
  orientationCard,
  stalledInboxNotice,
  type HookEvent,
  type ToolResult,
} from "@cotal-ai/connector-core";
import { createClaudeEventPlane, type ClaudeEventHolder, type ClaudeEventPlane } from "./claude-events.js";
import { claudeCommands, commandTurns } from "./commands.js";
import { openCommandFeed, type CommandFeed } from "./command-feed.js";
import { interactiveNative } from "./interactive-native.js";
import type { ModDelta } from "./command-frames.js";
import { claudeForkSource, type ClaudeTurnState } from "./fork-source.js";
import { createClaudeHandle, createWakePolicy, type WakePolicy } from "./hooks.js";
import { listClaudeModels } from "./models.js";
import { CLAUDE_RESOLVED_BIN_ENV, claudeNaming } from "./naming.js";
import { createClaudePrompts, launchedSessionHooks } from "./prompts.js";
import { claudeLocalStore, claudeRecordTitled } from "./saved-session-record.js";
import { createSessionGate } from "./session-gate.js";
import type { ClaudeHandoffState, ClaudeSupervisorSurface, ClaudeWorkerHandle } from "./seat-surface.js";
import { TURN_IMAGES_ENV } from "./turn-images.js";

export const WORKER_API_VERSION = 1;
export { connectorVersion };

/** Confirms a rename in the session's own transcript, read from the seat's Claude store. Undefined
 *  where the seat has no readable store, so no rename is offered. */
function titleCheck(env: NodeJS.ProcessEnv) {
  const cwd = realpathSync(process.cwd());
  const store = claudeLocalStore(cwd, env);
  return store ? (id: string, title: string) => claudeRecordTitled(store, cwd, id, title).catch(() => false) : undefined;
}

function buildWorkerCommands(opts: {
  env: NodeJS.ProcessEnv;
  armed: boolean;
  warn: (msg: string) => void;
  feed: () => CommandFeed | undefined;
  agent: () => MeshAgent;
  interrupting: () => () => Promise<void>;
  publishes: () => boolean;
  openTurn: () => ReturnType<ClaudeEventPlane["openTurn"]>;
}) {
  return claudeCommands({
    feed: opts.feed,
    interrupting: opts.interrupting,
    warn: opts.warn,
    publishes: opts.publishes,
    steer: { armed: opts.publishes, openTurn: opts.openTurn },
    ...(opts.armed ? { openTurn: opts.openTurn } : {}),
    imageDir: opts.env[TURN_IMAGES_ENV] || undefined,
    native: interactiveNative(opts.feed, titleCheck(opts.env)),
    onStop: (stop) => opts.agent().once("stopping", stop),
    models: {
      catalog: () => listClaudeModels({ resolvedBinaries: { claude: opts.env[CLAUDE_RESOLVED_BIN_ENV]?.trim() || "claude" } }),
      launchEffort: opts.env.COTAL_VARIANT || undefined,
    },
  });
}

function buildWorkerFork(
  env: NodeJS.ProcessEnv,
  claudePid: number | undefined,
  lifecycleUid: string | undefined,
  getFeed: () => CommandFeed | undefined,
) {
  if (process.platform !== "linux" || claudePid === undefined) return undefined;
  const readModState = async (): Promise<ClaudeTurnState | undefined> => {
    const feed = getFeed();
    if (!feed || feed.unsupported() !== undefined) return undefined;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<undefined>((resolve) => { timer = setTimeout(resolve, 5_000, undefined); });
    try {
      const answer = await Promise.race([feed.request({ op: "state" }), late]);
      return answer?.op === "state" ? { running: answer.running, turns: answer.turns, session: answer.session } : undefined;
    } catch { return undefined; }
    finally { clearTimeout(timer); }
  };
  return claudeForkSource({
    directory: realpathSync(process.cwd()),
    store: () => claudeLocalStore(realpathSync(process.cwd()), env),
    state: readModState,
    runtimeId: () => processRuntime(lifecycleUid).id,
  });
}

export function createClaudeWorker(surface: ClaudeSupervisorSurface, handoff?: ClaudeHandoffState): ClaudeWorkerHandle {
  const { env, config, warn } = surface;
  let channelActive = handoff ? handoff.negotiated.claudeChannel : surface.negotiated.claudeChannel;
  let events: ClaudeEventHolder | undefined;
  let wake: WakePolicy | undefined;
  let feed: CommandFeed | undefined;
  let plane: ClaudeEventPlane | undefined;
  let swapDraining = false;

  const claude = createClaudeHandle({
    env,
    events: () => events,
    surfaced: (items) => wake?.surfaced(items),
    orientation: async () => (agent.connected ? orientationCard(agent, config, "claude-code", env) : undefined),
    idle: () => turns.idle(),
    ...(handoff ? { initial: { turnOpen: handoff.turnOpen, lastDelivery: handoff.lastDelivery } } : {}),
  });

  const armed = eventPlaneArmed(config, env);
  const dispatcher = buildWorkerCommands({
    env,
    armed,
    warn,
    feed: () => feed,
    agent: () => agent,
    interrupting: () => claude.interrupting(agent),
    publishes: () => events !== undefined,
    openTurn: () => plane?.openTurn(),
  });

  const agent = new MeshAgent(config, env, {
    withholdProcessCwd: true,
    onceClaimBound: true,
    commands: dispatcher,
    naming: claudeNaming(env, config.model),
    ...(handoff ? { handoff: handoff.agent } : {}),
  });
  const turns = commandTurns(agent);
  plane = armed ? createClaudeEventPlane(agent, config, env) : undefined;
  events = plane?.events;

  const prompts = createClaudePrompts({ desk: () => agent.prompts, warn });
  const hooks = launchedSessionHooks(prompts, claude, warn, {
    bindPermission: (onResolve) => surface.bindPermission(onResolve),
    onPermissionSettled: () => surface.onLatchCleared(),
  });
  const gate = createSessionGate(
    agent,
    hooks.handle,
    handoff ? { session: handoff.session, turnOpen: handoff.turnOpen } : undefined,
  );

  wake = createWakePolicy(agent, (params) => surface.notifyChannel(params), warn);
  wake.setChannelActive(channelActive);

  const specs = cotalToolSpecs(config, "claude-code", env, undefined, claude.inboxDeliveryNote);
  const byName = new Map(specs.map((s) => [s.name, s]));
  const fork = buildWorkerFork(env, surface.claudePid, config.lifecycleUid, () => feed);

  const openCommandSocket = async (): Promise<void> => {
    if (surface.claudePid === undefined) return;
    feed = await openCommandFeed(surface.claudePid, { warn });
    if (plane) feed.stream((list: ModDelta[]) => plane.deltas(list), (edge) => plane.compaction(edge), () => plane.feedLost());
  };

  return {
    version: connectorVersion(),
    get capabilities() { return { claudeChannel: channelActive }; },
    agent,
    async start(): Promise<void> {
      await openCommandSocket();
      void agent.start().catch(() => {});
    },
    async startFromHandoff(): Promise<void> {
      await openCommandSocket();
      void agent.start().catch(() => {});
      await agent.waitUntilConnected(15_000);
    },
    async callTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
      const spec = byName.get(name);
      if (!spec) return { isError: true, text: `unknown Cotal tool: ${name}` };
      const res = await spec.run(agent, config, args);
      if (name !== "cotal_inbox") {
        const notice = stalledInboxNotice(agent);
        if (notice) return { ...res, text: `${res.text}\n${notice}` };
      }
      return res;
    },
    handleHook: (ev: HookEvent, ctx: { signal: AbortSignal }) => {
      if (swapDraining) return Promise.resolve({});
      return gate.handle(agent, ev, ctx);
    },
    onHookReply: (ev: HookEvent, delivered: boolean, handoffFlag: boolean) => hooks.onReply(ev, delivered, handoffFlag),
    session: () => gate.session(),
    quiesce: () => gate.quiesce(),
    ...(fork ? { onForkSource: fork } : {}),
    setChannelActive: (active: boolean) => {
      channelActive = active;
      wake?.setChannelActive(active);
    },
    hasActiveLatch: () => agent.queuedCommands > 0 || agent.quiesced || agent.inboxPreview().some((i) => i.id === ""),
    async beginSwapDrain(): Promise<void> { swapDraining = true; },
    cancelSwapDrain(): void { swapDraining = false; },
    async suspendForHandoff(): Promise<ClaudeHandoffState> {
      prompts.sessionEnd();
      plane?.stop();
      feed?.close();
      wake?.stop();
      await events?.close();
      const gateState = gate.exportState();
      const hookState = claude.exportState();
      const agentHandoff = await agent.suspendForHandoff();
      return {
        agent: agentHandoff,
        session: gateState.session,
        turnOpen: gateState.turnOpen || hookState.turnOpen,
        lastDelivery: hookState.lastDelivery,
        negotiated: { claudeChannel: channelActive },
      };
    },
    async abortSwap(): Promise<void> {
      prompts.sessionEnd();
      plane?.stop();
      feed?.close();
      wake?.stop();
      await events?.close().catch(() => {});
      await agent.suspendForHandoff().catch(() => {});
    },
    async close(): Promise<void> {
      prompts.sessionEnd();
      plane?.stop();
      feed?.close();
      wake?.stop();
      await events?.close().catch(() => {});
      await agent.stop();
    },
  };
}
