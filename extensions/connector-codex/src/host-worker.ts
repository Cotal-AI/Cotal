import { realpathSync } from "node:fs";
import { processRuntime, reportedCondition, type PresenceCondition } from "@cotal-ai/core";
import {
  askBackgroundWork,
  connectorVersion,
  eventPlaneArmed,
  JsonlFileSource,
  MeshAgent,
  type AgentConfig,
  type InboxItem,
} from "@cotal-ai/connector-core";
import type { ThreadItem } from "./app-server.js";
import type { CodexRecord } from "./agui-map.js";
import { waitForRollout } from "./agui-rollout.js";
import { codexBackgroundWork } from "./background-work.js";
import { codexCommands } from "./commands.js";
import { codexEventBindings, type CodexEventBinding } from "./codex-events.js";
import { codexForkSource } from "./fork-source.js";
import { codexHostControl } from "./host-control.js";
import { hostPresence } from "./host-presence.js";
import type { CodexHandoffState, CodexSupervisorSurface, CodexWorkerHandle } from "./host-surface.js";
import { CodexTurnLoop } from "./host-turn-loop.js";
import { buildCodexMcpDelegate } from "./mcp.js";
import { codexNaming } from "./naming.js";
import { createCodexPrompts, followDriver, type CodexPrompts } from "./prompts.js";
import { CodexSentRuns, type SentRunReport } from "./sent-runs.js";
import { persistCodexSession } from "./session.js";

export const WORKER_API_VERSION = 1;
export { connectorVersion };

const MESH_READY_TIMEOUT_MS = 15_000;
const ROLLOUT_ATTEMPTS = 40;

function createEventController(
  agent: MeshAgent,
  config: AgentConfig,
  surface: CodexSupervisorSurface,
  onRunOpened: (turnId: string, run: SentRunReport) => void,
  initial?: CodexHandoffState["events"],
) {
  const eventsArmed = eventPlaneArmed(config);
  const newEventBinding = codexEventBindings(agent, config, {
    log: surface.log,
    meshReadyTimeoutMs: MESH_READY_TIMEOUT_MS,
    onRunOpened,
  });
  let events: CodexEventBinding | undefined;
  let rollout: string | undefined;
  let eventsThread: string | undefined = initial?.eventsThread;
  let binding = false;
  let missedBind = false;

  async function drainBinding(): Promise<void> {
    if (events === undefined) return;
    events.abandon();
    if (rollout !== undefined) events.holder.flush(rollout);
    events.holder.closeRun(Date.now());
    await events.holder.settled();
    events.close();
  }

  async function bindEvents(threadId: string, attempts: number): Promise<void> {
    if (!eventsArmed) return;
    if (binding) { missedBind = true; return; }
    binding = true;
    try {
      const path = await waitForRollout(surface.codexHome, threadId, { attempts, intervalMs: attempts > 1 ? 250 : 0 });
      if (surface.isStopping() || eventsThread !== threadId) return;
      if (path === undefined) {
        if (events !== undefined) { await drainBinding(); events = undefined; rollout = undefined; }
        surface.log(`AG-UI: no rollout file yet for thread ${threadId}, will look again at the next turn`);
        return;
      }
      if (rollout === path && events !== undefined) return;
      if (events !== undefined) await drainBinding();
      const startCursor = (await new JsonlFileSource<CodexRecord>(path).read(undefined)).cursor;
      if (surface.isStopping()) return;
      events = newEventBinding(path, startCursor);
      rollout = path;
      events.holder.adopt(path);
      events.holder.flush(path);
      surface.log(`AG-UI: publishing thread ${threadId} from ${JSON.stringify(path)} (the stream starts here, anything already written is not republished)`);
    } finally {
      binding = false;
      const retry = missedBind;
      missedBind = false;
      if (eventsThread !== undefined && eventsThread !== threadId) void bindEvents(eventsThread, attempts);
      else if (retry && rollout === undefined && eventsThread !== undefined) void bindEvents(eventsThread, 1);
    }
  }

  const flushEvents = (): void => {
    if (rollout !== undefined) { events?.holder.flush(rollout); return; }
    if (eventsArmed && eventsThread !== undefined) void bindEvents(eventsThread, 1);
  };

  return {
    armThread(threadId: string): void {
      if (!eventsArmed) return;
      eventsThread = threadId;
      void bindEvents(threadId, ROLLOUT_ATTEMPTS);
    },
    async reopenFromHandoff(state: CodexHandoffState["events"]): Promise<void> {
      if (!eventsArmed) return;
      eventsThread = state.eventsThread;
      if (!state.rollout) { if (eventsThread) void bindEvents(eventsThread, 1); return; }
      const startCursor = (await new JsonlFileSource<CodexRecord>(state.rollout).read(undefined)).cursor;
      events = newEventBinding(state.rollout, startCursor);
      events.restoreStreamingState(state.streaming, state.unjournaled);
      rollout = state.rollout;
      events.holder.adopt(state.rollout);
      events.holder.flush(state.rollout);
    },
    async exportForSwap(): Promise<CodexHandoffState["events"]> {
      if (events && rollout) {
        const state = await events.suspendForSwap(rollout);
        const savedRollout = rollout;
        events = undefined;
        rollout = undefined;
        return { eventsThread, rollout: savedRollout, streaming: state.streaming, unjournaled: state.unjournaled };
      }
      return { eventsThread, rollout, streaming: [], unjournaled: [] };
    },
    flushEvents,
    openRun: () => events?.openRun(),
    started: (item: ThreadItem) => events?.started(item),
    settle: (id: string) => events?.settle(id),
    delta: (itemId: string, text: string, kind: "text" | "reasoning") => events?.delta(itemId, text, kind),
    plan: (update: { explanation: unknown; plan: unknown }) => events?.plan(update),
    abandonForCrash(): void {
      events?.abandon();
      if (rollout !== undefined) events?.holder.flush(rollout);
      void events?.holder.closeRun(Date.now(), { message: "Codex app-server exited before the turn completed" });
    },
    async shutdownDrain(): Promise<void> {
      events?.abandon();
      flushEvents();
      events?.holder.closeRun(Date.now());
      await events?.holder.settled();
      events?.close();
    },
  };
}

function bindDriverListeners(
  surface: CodexSupervisorSurface,
  agent: MeshAgent,
  prompts: CodexPrompts,
  events: ReturnType<typeof createEventController>,
  turnLoop: CodexTurnLoop,
  presence: ReturnType<typeof hostPresence>,
): () => void {
  const { driver } = surface;
  const onTurnStarted = () => {
    agent.noteActivity();
    events.flushEvents();
    turnLoop.bumpBoundaryGen();
    void presence.safeStatus("working");
    void turnLoop.steerPending();
  };
  const onWaiting = (detail: string, condition?: PresenceCondition) => {
    if (condition) void presence.safeCondition(condition);
    void presence.safeStatus("waiting", detail, detail === "item/tool/requestUserInput");
  };
  const onAnswered = () => void presence.safeStatus("working");
  const unfollow = followDriver(driver, prompts, () => void presence.safeStatus("working"));
  const onTurnCompleted = ({ status, condition, owned }: { status: string; condition?: PresenceCondition; owned: boolean }) => {
    events.flushEvents();
    surface.feed(`— turn ${status}`);
    if (status === "failed" && condition) void presence.safeCondition(condition);
    turnLoop.completeTurn(status, owned, status === "failed" ? condition?.message ?? reportedCondition("failed").message : undefined);
  };
  const onItemStarted = (item: ThreadItem) => {
    agent.noteActivity();
    events.started(item);
    // The feed is this terminal's. Presence is the whole space's, so it names the kind of work alone.
    if (item.type === "commandExecution" && typeof item.command === "string") {
      surface.feed(`$ ${item.command}`);
      void presence.safeStatus("working", "shell command");
    } else if (item.type === "mcpToolCall") {
      surface.feed(`⚒ ${item.tool ?? "?"}`);
      void presence.safeStatus("working", String(item.tool ?? ""));
    }
  };
  const onItemCompleted = (item: ThreadItem) => {
    agent.noteActivity();
    if ((item.type === "agentMessage" || item.type === "reasoning") && item.id) events.settle(item.id);
    events.flushEvents();
    if (item.type === "agentMessage" && item.text?.trim()) surface.feed(`● ${item.text.trim()}`);
  };
  const onWork = () => agent.noteActivity();
  const onTextDelta = (itemId: string, text: string, kind: "text" | "reasoning") => events.delta(itemId, text, kind);
  const onPlanUpdated = (update: { explanation: unknown; plan: unknown }) => events.plan(update);

  driver.on("turnStarted", onTurnStarted);
  driver.on("waiting", onWaiting);
  driver.on("answered", onAnswered);
  driver.on("turnCompleted", onTurnCompleted);
  driver.on("itemStarted", onItemStarted);
  driver.on("itemCompleted", onItemCompleted);
  driver.on("work", onWork);
  driver.on("textDelta", onTextDelta);
  driver.on("planUpdated", onPlanUpdated);

  return () => {
    unfollow();
    driver.off("turnStarted", onTurnStarted);
    driver.off("waiting", onWaiting);
    driver.off("answered", onAnswered);
    driver.off("turnCompleted", onTurnCompleted);
    driver.off("itemStarted", onItemStarted);
    driver.off("itemCompleted", onItemCompleted);
    driver.off("work", onWork);
    driver.off("textDelta", onTextDelta);
    driver.off("planUpdated", onPlanUpdated);
  };
}

interface WorkerHandleDeps {
  surface: CodexSupervisorSurface;
  handoff: CodexHandoffState | undefined;
  config: AgentConfig;
  driver: CodexSupervisorSurface["driver"];
  checkpoint: string | undefined;
  agent: MeshAgent;
  prompts: CodexPrompts;
  presence: ReturnType<typeof hostPresence>;
  turnLoop: CodexTurnLoop;
  events: ReturnType<typeof createEventController>;
  sentRuns: CodexSentRuns;
  control: ReturnType<typeof codexHostControl>;
  forkSource: ReturnType<typeof codexForkSource> | undefined;
  mcpDelegate: ReturnType<typeof buildCodexMcpDelegate>;
  detachDriver: () => void;
  recovery: { held: boolean; live(): boolean; refresh: (() => void) | undefined; stopWatch: (() => void) | undefined };
}

function createWorkerHandle(d: WorkerHandleDeps): CodexWorkerHandle {
  const { surface, handoff, config, driver, checkpoint, agent, prompts, presence, turnLoop, events,
    sentRuns, control, forkSource, mcpDelegate, detachDriver, recovery } = d;
  let agentStart: Promise<void> | undefined;
  let quiesceInProgress = false;
  const superseded = (gen: number): boolean => surface.isStopping() || !driver.isCurrent(gen);
  return {
    version: connectorVersion(),
    agent,
    get quiesced() { return agent.quiesced; },
    holdRequest: (request) => prompts.hold(request),
    isTuiReady: () => surface.isReady() && !surface.isStopping() && !agent.quiesced && !!driver.remote && !!driver.thread,
    boundThread: () => surface.isReady() && !surface.isStopping() && !agent.quiesced && !driver.stopped ? driver.thread : undefined,
    controlOpts: () => ({
      onSession: control.onSession,
      sessionConfirmed: control.sessionConfirmed,
      onSleepCheck: control.onSleepCheck,
      onQuiesce: async () => {
        quiesceInProgress = true;
        try { return await control.onQuiesce!(); }
        finally { quiesceInProgress = false; if (!agent.quiesced) surface.onLatchCleared(); }
      },
      onUnquiesce: async () => {
        const reply = await control.onUnquiesce!();
        if (reply.ok) surface.onLatchCleared();
        return reply;
      },
      ...(forkSource ? { onForkSource: forkSource } : {}),
    }),
    mcpDelegate: () => mcpDelegate,
    async comeOnline(threadId: string, gen: number): Promise<void> {
      if (superseded(gen)) return;
      if (surface.getCheckpointedThread() !== threadId) persistCodexSession(checkpoint, threadId, "running");
      surface.setCheckpointedThread(threadId);
      agent.setContextId(threadId);
      events.armThread(threadId);
      recovery.refresh?.();
      if (!agentStart) { void agent.start().catch(() => {}); agentStart = agent.waitUntilConnected(MESH_READY_TIMEOUT_MS); }
      await agentStart;
      if (driver.model) await agent.setModel(driver.model, config.variant).catch(() => {});
    },
    async publishIdle(): Promise<void> { await presence.safeStatus("idle"); },
    async startInitialDrive(prompt?: string): Promise<void> {
      if (prompt) await turnLoop.drive(prompt);
      else if (agent.pendingWake() > 0 || agent.queuedCommands > 0) void turnLoop.drive();
    },
    onAppServerClosed(): void {
      recovery.held = surface.isPermissionRecoveryHeld?.() === true;
      recovery.refresh?.();
      turnLoop.resetForCrash(recovery.held ? "permission recovery required" : undefined);
      events.abandonForCrash();
      if (recovery.held) void presence.safeCondition({ code: "failed", source: "permission-write-unresolved",
        message: "Codex stopped this runtime because a permission write has no definitive answer. Stop and relaunch it to recover." });
    },
    async onAppServerRestarted(_threadId: string, gen: number): Promise<void> {
      await presence.safeStatus("idle");
      if (!superseded(gen)) {
        recovery.refresh?.();
        turnLoop.resume();
      }
    },
    hasPendingPrompts: () => prompts.pending === true,
    hasEmptyIdSurfaced: () => turnLoop.hasEmptyIdSurfaced(),
    hasOutstandingCommandWork: () => turnLoop.hasOutstandingCommandWork(),
    hasQueuedCommandsOrQuiesce: () => agent.queuedCommands > 0 || agent.hasPendingOptionWrite || turnLoop.isBusy() || agent.quiesced || quiesceInProgress,
    async beginSwapDrain(): Promise<void> {
      await turnLoop.beginSwapDrain();
      agent.pauseOptionAdmissions();
    },
    cancelSwapDrain(): void {
      agent.resumeOptionAdmissions();
      turnLoop.cancelSwapDrain();
    },
    async suspendForHandoff(): Promise<CodexHandoffState> {
      recovery.stopWatch?.();
      detachDriver();
      const eventState = await events.exportForSwap();
      const turnState = turnLoop.exportState();
      const agentHandoff = await agent.suspendForHandoff(turnState.surfaced);
      return { agent: agentHandoff, turnLoop: turnState, events: eventState, sentRuns: sentRuns.exportHandoff(), threadId: driver.thread };
    },
    async startFromHandoff(): Promise<void> {
      if (handoff?.threadId) agent.setContextId(handoff.threadId);
      void agent.start().catch(() => {});
      agentStart = agent.waitUntilConnected(MESH_READY_TIMEOUT_MS);
      await agentStart;
      await agent.waitUntilAgentEndpoint(MESH_READY_TIMEOUT_MS);
      if (driver.model) await agent.setModel(driver.model, config.variant).catch(() => {});
      if (handoff) await events.reopenFromHandoff(handoff.events);
      recovery.held = recovery.live();
      recovery.refresh?.();
      if (recovery.held) {
        await presence.safeStatus("waiting", "permission recovery required", true);
        await presence.safeCondition({ code: "failed", source: "permission-write-unresolved",
          message: "Codex stopped this runtime because a permission write has no definitive answer. Stop and relaunch it to recover." });
      } else await presence.safeStatus(driver.busy ? "working" : "idle");
    },
    resumeAfterSwap(): void { agent.resumeOptionAdmissions(); turnLoop.resumeAfterSwap(); },
    async abortSwap(): Promise<void> { recovery.stopWatch?.(); detachDriver(); await agent.suspendForHandoff().catch(() => {}); },
    async shutdownDrain(): Promise<void> { turnLoop.clearErrorRetry(); await events.shutdownDrain(); },
    async stopAgent(): Promise<void> { recovery.stopWatch?.(); await presence.safeStatus("offline"); await agent.stop(); },
    detachDriver(): void { recovery.stopWatch?.(); detachDriver(); },
  };
}

/** Construct a Codex host worker bound to the resident supervisor surface. */
export function createCodexWorker(surface: CodexSupervisorSurface, handoff?: CodexHandoffState): CodexWorkerHandle {
  const { config, driver, codexHome, checkpoint, codexBin, baseOverrides, tui } = surface;
  const sentRuns = new CodexSentRuns((id, run) => agent.reportSentRun(id, run));
  if (handoff) sentRuns.restoreHandoff(handoff.sentRuns);
  let events: ReturnType<typeof createEventController> | undefined;
  // A current host exposes its close-time decision. An older host has no reader, so its worker
  // retains the pre-decision behavior and does not infer a hold from driver state.
  const recovery = {
    held: surface.isPermissionRecoveryHeld?.() === true,
    live: (): boolean => surface.isPermissionRecoveryHeld?.() === true || recovery.held,
    refresh: undefined as (() => void) | undefined,
    stopWatch: undefined as (() => void) | undefined,
  };

  const commands = codexCommands(
    () => driver,
    { armed: eventPlaneArmed(config), openRun: () => events?.openRun() },
    (id, turnId) => sentRuns.turnStarted(id, turnId),
    { fixed: config.fixedOptions, policed: config.modelPolicy },
    () => (tui.attached ? "a Codex TUI is attached to this thread, and a turn it starts would be replaced by the compaction; use /compact in the TUI" : undefined),
    () => tui.attached,
    (model, variant) => agent.showModelSwitch(model, variant).catch((e: Error) => surface.log(`model command: presence does not show ${model} yet: ${e.message}`)),
    () => recovery.live() ? "this Codex runtime is held because a permission write has no definitive answer" : undefined,
  );
  // The mesh endpoint survives app-server replacement. Its steer description may change twice.
  commands.watch = changed => { recovery.refresh = changed; };
  recovery.stopWatch = surface.watchPermissionRecoveryHeld?.((held) => {
    recovery.held = held;
    recovery.refresh?.();
    if (held) void (async () => {
      await presence.safeStatus("waiting", "permission recovery required", true);
      await presence.safeCondition({ code: "failed", source: "permission-write-unresolved",
        message: "Codex stopped this runtime because a permission write has no definitive answer. Stop and relaunch it to recover." });
    })();
  });
  const agent = new MeshAgent(config, undefined, {
    writeDiagnostic: surface.writeLogLine,
    commands,
    naming: codexNaming({ bin: codexBin ?? "codex", codexHome, overrides: baseOverrides, model: () => driver.model, launchPrompt: surface.launchPrompt }),
    ...(handoff ? { handoff: handoff.agent } : {}),
  });

  events = createEventController(agent, config, surface, (turnId, run) => sentRuns.runOpened(turnId, run), handoff?.events);
  const prompts = createCodexPrompts({
    desk: () => agent.prompts,
    respond: (request, result) => driver.respond(request, result),
    warn: surface.log,
    onSettled: () => surface.onLatchCleared(),
  });
  const presence = hostPresence(agent);
  const turnLoop = new CodexTurnLoop({ agent, surface, safeStatus: presence.safeStatus, safeCondition: presence.safeCondition, initial: handoff?.turnLoop });
  const detachDriver = bindDriverListeners(surface, agent, prompts, events, turnLoop, presence);

  agent.on("incoming", (item: InboxItem) => turnLoop.onIncoming(item));
  agent.on("mention-wake", (item: InboxItem) => turnLoop.noteMentionWake(item));
  agent.on("wake", () => { if (!driver.busy) void turnLoop.drive(); });
  agent.on("command", () => void turnLoop.drive());
  agent.on("option-pending", () => surface.onLatchCleared());

  const session = () => surface.isReady() && !driver.stopped ? driver.thread : undefined;
  const busyReason = () =>
    turnLoop.isBusy() || driver.busy || driver.turnRequestPending || prompts.pending || agent.queuedCommands > 0
      ? "Codex turn, approval, command or delivery is in flight" : undefined;

  const control = codexHostControl({
    agent, codexHome, checkpoint, tui,
    shutdown: () => void surface.requestShutdown(),
    generation: () => driver.gen,
    session,
    stopping: () => surface.isStopping(),
    busyReason,
    confirmIdle: (threadId) => driver.confirmIdle(threadId),
    background: (threadId) => askBackgroundWork(() => codexBackgroundWork(driver, threadId)),
    resume: () => { turnLoop.resume(); surface.onLatchCleared(); },
  });
  const forkSource = process.platform === "linux"
    ? codexForkSource({
        codexHome, directory: realpathSync(process.cwd()), session,
        busy: () => surface.isStopping() || agent.quiesced || busyReason() !== undefined,
        confirmIdle: (threadId) => driver.confirmIdle(threadId),
        runtimeId: () => processRuntime(config.lifecycleUid).id,
      })
    : undefined;
  const mcpDelegate = buildCodexMcpDelegate(agent, config, () => turnLoop.personsTurn);

  return createWorkerHandle({ surface, handoff, config, driver, checkpoint, agent, prompts, presence,
    turnLoop, events, sentRuns, control, forkSource, mcpDelegate, detachDriver, recovery });
}
