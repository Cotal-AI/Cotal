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
import { interactiveSeatConsent } from "./seat-consent.js";
import { createClaudeEventPlane, type ClaudeEventHolder, type ClaudeEventPlane } from "./claude-events.js";
import { commandTurns } from "./commands.js";
import { openCommandFeed, type CommandFeed } from "./command-feed.js";
import type { ModDelta } from "./command-frames.js";
import { claudeForkSource, type ClaudeTurnState } from "./fork-source.js";
import { createClaudeHandle, createWakePolicy, type WakePolicy } from "./hooks.js";
import { claudeNaming } from "./naming.js";
import { createClaudePrompts, launchedSessionHooks } from "./prompts.js";
import { claudeLocalStore } from "./saved-session-record.js";
import { claudeSessionCommands } from "./session-commands.js";
import { createSessionGate } from "./session-gate.js";
import type { ClaudeHandoffState, ClaudeSupervisorSurface, ClaudeWorkerHandle } from "./seat-surface.js";

export const WORKER_API_VERSION = 1;
export { connectorVersion };

const CLAUDE_WAKE_META_KEY = "ai.cotal.claude.idle-wake";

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
  let commandReaderWatchStop: (() => void) | undefined;
  let wakeProofTimer: ReturnType<typeof setTimeout> | undefined;
  let wakeFailureSince: number | undefined;
  let wakeConditionSet = false;

  const reportWakeProof = (): void => {
    const status = feed?.readerStatus();
    void agent.setCardMeta({ [CLAUDE_WAKE_META_KEY]: {
      connectorVersion: connectorVersion(),
      ...(status?.claudeVersion ? { harnessVersion: status.claudeVersion } : {}),
      commandReader: status?.attached ? "attached" : "not-attached",
    } }).catch(() => {});
    if (status?.attached) {
      clearTimeout(wakeProofTimer);
      wakeProofTimer = undefined;
      wakeFailureSince = undefined;
      if (wakeConditionSet && agent.connected && agent.status !== "working") {
        wakeConditionSet = false;
        void agent.setCondition(null).catch(() => {});
      }
      return;
    }
    const reason = status?.reason ?? "the command reader did not attach; idle wake depends on Claude channel admission";
    wakeFailureSince ??= Date.now();
    if (agent.connected) {
      wakeConditionSet = true;
      void agent.setCondition({ code: "failed", source: "claude-idle-wake", message: reason, since: wakeFailureSince }).catch(() => {});
    }
  };

  const commandWake = (): ((text: string) => Promise<void>) | undefined => {
    const current = feed;
    if (!current || current.unsupported() !== undefined) return undefined;
    return async (text: string): Promise<void> => {
      const answer = await current.request({ op: "wake", text });
      if (answer.op === "error") throw new Error(answer.reason);
      if (answer.op !== "wake") throw new Error(`the command mod answered a wake request with ${answer.op}`);
      if (answer.outcome === "refused") throw new Error(answer.reason);
    };
  };

  const claude = createClaudeHandle({
    env,
    events: () => events,
    surfaced: (items) => wake?.surfaced(items),
    orientation: async () => (agent.connected ? orientationCard(agent, config, "claude-code", env) : undefined),
    idle: () => turns.idle(),
    ...(handoff ? { initial: { turnOpen: handoff.turnOpen, lastDelivery: handoff.lastDelivery } } : {}),
  });

  const armed = eventPlaneArmed(config, env);
  const dispatcher = claudeSessionCommands({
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
    // Only Cotal's own launch of this seat reads the consent; a link or a hand configuration is off.
    mcpConsent: interactiveSeatConsent(env),
    naming: claudeNaming(env, config.model),
    ...(handoff ? { handoff: handoff.agent } : {}),
  });
  const turns = commandTurns(agent);
  plane = armed ? createClaudeEventPlane(agent, config, env) : undefined;
  events = plane?.events;

  const prompts = createClaudePrompts({ desk: () => agent.prompts, warn, claudeVersion: () => feed?.claudeVersion?.() });
  const hooks = launchedSessionHooks(prompts, claude, warn, {
    bindPermission: (onResolve) => surface.bindPermission(onResolve),
    onPermissionSettled: () => surface.onLatchCleared(),
  });
  const gate = createSessionGate(
    agent,
    hooks.handle,
    handoff ? { session: handoff.session, turnOpen: handoff.turnOpen } : undefined,
  );

  wake = createWakePolicy(agent, (params) => surface.notifyChannel(params), warn, commandWake);
  wake.setChannelActive(channelActive);

  const specs = cotalToolSpecs(config, "claude-code", env, undefined, claude.inboxDeliveryNote);
  const byName = new Map(specs.map((s) => [s.name, s]));
  const fork = buildWorkerFork(env, surface.claudePid, config.lifecycleUid, () => feed);

  const openCommandSocket = async (): Promise<void> => {
    if (surface.claudePid === undefined) return;
    feed = await openCommandFeed(surface.claudePid, { warn });
    commandReaderWatchStop = feed.watch(() => { wake?.commandReaderChanged(); reportWakeProof(); });
    if (plane) feed.stream((list: ModDelta[]) => plane.deltas(list), (edge) => plane.compaction(edge), () => plane.feedLost());
  };

  return {
    version: connectorVersion(),
    get capabilities() { return { claudeChannel: channelActive }; },
    agent,
    wakeStatus: () => {
      const reader = feed?.readerStatus() ?? { attached: false, awaiting: surface.claudePid !== undefined };
      return {
        connectorVersion: connectorVersion(),
        channelActive,
        commandReaderAttached: reader.attached,
        commandReaderAwaiting: reader.awaiting,
        ...(reader.claudeVersion ? { claudeVersion: reader.claudeVersion } : {}),
        ...(reader.reason ? { commandReaderReason: reader.reason } : {}),
      };
    },
    async start(): Promise<void> {
      await openCommandSocket();
      void agent.start().catch((error) => surface.startRefused(error));
      wakeProofTimer = setTimeout(reportWakeProof, 15_000);
      wakeProofTimer.unref?.();
    },
    async startFromHandoff(): Promise<void> {
      await openCommandSocket();
      void agent.start().catch(() => {}); // The readiness wait below reports the refusal.
      await agent.waitUntilConnected(15_000);
      wakeProofTimer = setTimeout(reportWakeProof, 15_000);
      wakeProofTimer.unref?.();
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
      clearTimeout(wakeProofTimer);
      plane?.stop();
      commandReaderWatchStop?.();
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
      clearTimeout(wakeProofTimer);
      plane?.stop();
      commandReaderWatchStop?.();
      feed?.close();
      wake?.stop();
      await events?.close().catch(() => {});
      await agent.suspendForHandoff().catch(() => {});
    },
    async close(): Promise<void> {
      prompts.sessionEnd();
      clearTimeout(wakeProofTimer);
      plane?.stop();
      commandReaderWatchStop?.();
      feed?.close();
      wake?.stop();
      await events?.close().catch(() => {});
      await agent.stop();
    },
  };
}
