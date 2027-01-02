import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { processRuntime } from "@cotal-ai/core";
import {
  connectorVersion,
  cotalToolSpecs,
  eventPlaneArmed,
  MeshAgent,
  orientationCard,
  stalledInboxNotice,
  type HookEvent,
} from "@cotal-ai/connector-core";
import { interactiveSeatConsent } from "./seat-consent.js";
import { createClaudeEventPlane, type ClaudeEventHolder, type ClaudeEventPlane } from "./claude-events.js";
import { commandTurns } from "./commands.js";
import { openCommandFeed, type CommandFeed } from "./command-feed.js";
import type { ModDelta } from "./command-frames.js";
import { claudeForkSource, type ClaudeTurnState } from "./fork-source.js";
import { createClaudeHandle, createWakePolicy, type WakePolicy } from "./hooks.js";
import { armManagedWakeReport, managedWake, watchManagedWake } from "./managed-wake.js";
import { claudeNaming } from "./naming.js";
import { createClaudePrompts, launchedSessionHooks } from "./prompts.js";
import { claudeLocalStore, assertClaudeSessionInReach } from "./saved-session-record.js";
import { claudeSessionCommands } from "./session-commands.js";
import { createSessionGate } from "./session-gate.js";
import { terminalSkills } from "./terminal-skills.js";
import type { ClaudeHandoffState, ClaudeSupervisorSurface, ClaudeWorkerHandle } from "./seat-surface.js";

export const WORKER_API_VERSION = 1;

/** Claude Code can start this server again while the seat runs, so a once task is marked in the private
 *  folder of the seat's control socket, which the launcher removes after the seat. */
const onceMarks = (env: NodeJS.ProcessEnv): string | undefined =>
  process.platform !== "win32" && env.COTAL_CONTROL_SOCKET ? dirname(env.COTAL_CONTROL_SOCKET) : undefined;

export { connectorVersion };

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

function stopManagedWake(stopReport: (() => void) | undefined, stopWatch: (() => void) | undefined): void {
  stopReport?.();
  stopWatch?.();
}

/** Open the command feed, attach its managed wake watch, and stream its event deltas. */
async function openManagedCommandFeed(
  claudePid: number | undefined,
  warn: (message: string) => void,
  managed: ReturnType<typeof managedWake>,
  wake: () => WakePolicy | undefined,
  plane: () => ClaudeEventPlane | undefined,
  env: NodeJS.ProcessEnv,
  idle: () => boolean,
): Promise<[CommandFeed?, (() => void)?, ReturnType<typeof terminalSkills>?]> {
  if (claudePid === undefined) {
    const skills = startTerminalSkills(env, undefined, idle);
    return [undefined, () => skills?.stop(), skills];
  }
  const feed = await openCommandFeed(claudePid, { warn });
  const stop = watchManagedWake(feed, wake, managed.report);
  const eventPlane = plane();
  if (eventPlane) feed.stream((list: ModDelta[]) => eventPlane.deltas(list), (edge) => eventPlane.compaction(edge), () => eventPlane.feedLost());
  const skills = startTerminalSkills(env, feed, idle);
  return [feed, () => { skills?.stop(); stop?.(); }, skills];
}

function startTerminalSkills(env: NodeJS.ProcessEnv, feed: CommandFeed | undefined, idle: () => boolean): ReturnType<typeof terminalSkills> {
  const skills = terminalSkills(env, feed, idle);
  skills?.start();
  return skills;
}

function createWorkerToolCaller(
  agent: MeshAgent,
  config: ClaudeSupervisorSurface["config"],
  env: NodeJS.ProcessEnv,
  inboxDeliveryNote: () => string | undefined,
): ClaudeWorkerHandle["callTool"] {
  const specs = cotalToolSpecs({ ...config, liveRightsAsk: true }, "claude-code", env, undefined, inboxDeliveryNote, undefined, true);
  const byName = new Map(specs.map((s) => [s.name, s]));
  return async function callTool(name, args) {
    const spec = byName.get(name);
    if (!spec) return { isError: true, text: `unknown Cotal tool: ${name}` };
    const res = await spec.run(agent, config, args);
    if (name !== "cotal_inbox") {
      const notice = stalledInboxNotice(agent);
      if (notice) return { ...res, text: `${res.text}\n${notice}` };
    }
    return res;
  };
}

/** Whether the Claude Code process that started this one still runs. Its end gives this process another parent, except
 *  on Windows, where the number itself is looked up. */
function runsUnder(pid: number): boolean {
  if (process.platform !== "win32") return process.ppid === pid;
  try { process.kill(pid, 0); return true; }
  catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
}

export function createClaudeWorker(surface: ClaudeSupervisorSurface, handoff?: ClaudeHandoffState): ClaudeWorkerHandle {
  const { env, config, warn } = surface;
  let channelActive = handoff ? handoff.negotiated.claudeChannel : surface.negotiated.claudeChannel;
  let events: ClaudeEventHolder | undefined;
  let wake: WakePolicy | undefined;
  let feed: CommandFeed | undefined;
  let plane: ClaudeEventPlane | undefined;
  let swapDraining = false;
  let commandReaderWatchStop: (() => void) | undefined, stopWakeReport: (() => void) | undefined;
  let skills: ReturnType<typeof terminalSkills>;

  const claude = createClaudeHandle({
    env,
    events: () => events,
    surfaced: (items) => wake?.surfaced(items), wakePromptSeen: (spent) => wake?.promptSeen(spent) ?? false,
    orientation: async () => (agent.connected ? orientationCard(agent, config, "claude-code", env) : undefined),
    idle: () => turns.idle(),
    interrupted: () => gate.interrupted(),
    running: () => surface.claudePid === undefined || runsUnder(surface.claudePid),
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
    settleSkills: () => skills?.beforeTurn(),
  });

  const agent = new MeshAgent(config, env, {
    withholdProcessCwd: true, onceClaimBound: true, onceMarks: onceMarks(env),
    commands: dispatcher,
    // Only Cotal's own launch of this seat reads the consent; a link or a hand configuration is off.
    mcpConsent: interactiveSeatConsent(env),
    naming: claudeNaming(env, config.model),
    ...(handoff ? { handoff: handoff.agent } : {}),
  });
  const turns = commandTurns(agent);
  const managed = managedWake(agent, surface.claudePid, () => channelActive, () => feed, () => skills?.beforeTurn());
  plane = armed ? createClaudeEventPlane(agent, config, env) : undefined;
  events = plane?.events;

  const claudeVersion = () => feed?.claudeVersion?.();
  const prompts = createClaudePrompts({ desk: () => agent.prompts, warn, claudeVersion });
  const hooks = launchedSessionHooks(prompts, claude, warn, {
    bindPermission: (onResolve) => surface.bindPermission(onResolve),
    onPermissionSettled: () => surface.onLatchCleared(),
  });
  const gate = createSessionGate(agent, hooks.handle, handoff, (session) => assertClaudeSessionInReach(session, realpathSync(process.cwd()), env), claudeVersion);

  wake = createWakePolicy(agent, (params) => surface.notifyChannel(params), warn, managed.commandWake);
  wake.setChannelActive(channelActive);

  const callTool = createWorkerToolCaller(agent, config, env, claude.inboxDeliveryNote);
  const fork = buildWorkerFork(env, surface.claudePid, config.lifecycleUid, () => feed);

  const openCommandSocket = async (): Promise<void> => {
    [feed, commandReaderWatchStop, skills] = await openManagedCommandFeed(surface.claudePid, warn, managed, () => wake, () => plane, env, () => !gate.exportState().turnOpen && !agent.stopping);
  };

  return {
    version: connectorVersion(),
    get capabilities() { return { claudeChannel: channelActive }; },
    agent,
    wakeStatus: managed.status,
    async start(): Promise<void> {
      await openCommandSocket();
      void agent.start().catch((error) => surface.startRefused(error));
      stopWakeReport = armManagedWakeReport(managed.report);
    },
    async startFromHandoff(): Promise<void> {
      await openCommandSocket();
      void agent.start().catch(() => {}); // The readiness wait below reports the refusal.
      await agent.waitUntilConnected(15_000);
      stopWakeReport = armManagedWakeReport(managed.report);
    },
    callTool,
    handleHook: (ev: HookEvent, ctx: { signal: AbortSignal }) => {
      if (swapDraining) return Promise.resolve({});
      return gate.handle(agent, ev, ctx);
    },
    onHookReply: (ev: HookEvent, delivered: boolean, handoffFlag: boolean) => hooks.onReply(ev, delivered, handoffFlag),
    session: () => gate.session(),
    confirmedSession: () => gate.confirmedSession(),
    savedChat: (directory) => {
      try {
        if (typeof directory !== "string" || directory !== realpathSync(process.cwd())) return undefined;
        const session = gate.exportState().session;
        const store = claudeLocalStore(directory, env);
        if (!session || !store?.initialized || session.transcript !== join(store.project, `${session.id}.jsonl`)) return undefined;
        return { sessionId: session.id, store: store.identity };
      } catch { return undefined; }
    },
    quiesce: () => gate.quiesce(),
    sleepCheck: () => gate.sleepCheck(),
    ...fork,
    setChannelActive: (active: boolean) => {
      channelActive = active;
      wake?.setChannelActive(active);
      managed.report();
      return channelActive;
    },
    hasActiveLatch: () => agent.queuedCommands > 0 || agent.quiesced || claude.carrying() || agent.inboxPreview().some((i) => i.id === ""),
    async beginSwapDrain(): Promise<void> { swapDraining = true; },
    cancelSwapDrain(): void { swapDraining = false; },
    async suspendForHandoff(): Promise<ClaudeHandoffState> {
      prompts.sessionEnd();
      stopManagedWake(stopWakeReport, commandReaderWatchStop);
      plane?.stop();
      feed?.close();
      wake?.stop();
      await events?.close();
      const gateState = gate.exportState();
      const hookState = claude.exportState();
      const agentHandoff = await agent.suspendForHandoff();
      return {
        agent: agentHandoff,
        session: gateState.session, background: gateState.background, seen: gateState.seen, unused: gateState.unused,
        turnOpen: gateState.turnOpen || hookState.turnOpen,
        lastDelivery: hookState.lastDelivery,
        negotiated: { claudeChannel: channelActive },
      };
    },
    async abortSwap(): Promise<void> {
      prompts.sessionEnd();
      stopManagedWake(stopWakeReport, commandReaderWatchStop);
      plane?.stop();
      feed?.close();
      wake?.stop();
      await events?.close().catch(() => {});
      await agent.suspendForHandoff().catch(() => {});
    },
    async close(): Promise<void> {
      prompts.sessionEnd();
      stopManagedWake(stopWakeReport, commandReaderWatchStop);
      plane?.stop();
      feed?.close();
      wake?.stop();
      await events?.close().catch(() => {});
      await agent.stop();
    },
  };
}
