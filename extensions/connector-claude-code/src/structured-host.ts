import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { lstatSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  MeshAgent, briefing, configFromEnv, launchConsent, controlFromEnv, eventPlaneArmed, registerOnceExit, scrubLaunchMaterial, startControlServer,
  type AgentCommand, type AgentTurn, type CommandDispatcher, type McpDispatcher, type NativeDispatcher,
} from "@cotal-ai/connector-core";
import { recordAnsweredFork } from "./carried.js";
import { PERMISSION_MODE_ID, STRUCTURED_PLAN_ENV, structuredChildEnv, structuredSystemText, type StructuredLaunchPlan } from "./structured-launch.js";
import { ClaudeStructuredTransport, StructuredRefused, record, structuredHandshakeRefusal } from "./structured-transport.js";
import { StructuredEvents } from "./structured-events.js";
import { structuredExtensions } from "./structured-extensions.js";
import { structuredNative } from "./structured-native.js";
import { claudeMcp } from "./mcp-change.js";
import { claudeNaming } from "./naming.js";
import { seatMcpAbsence, seatMcpFromEnv } from "./seat-mcp-launch.js";
import { StructuredPrompts } from "./structured-prompts.js";
import { StructuredSeat } from "./structured-seat.js";
import { bindStructuredSessionReads } from "./structured-session-reads.js";
import { structuredTasks } from "./structured-tasks.js";
import { runStructuredToolsProxy, startStructuredTools } from "./structured-tools.js";
import { checkClaudeSleep, quiesceClaudeSession, unquiesceClaudeSession, type ClaudeBackground, type ClaudeHeldSession } from "./session-gate.js";
import { reopenArgs } from "./session-reopen.js";
import { claudeProjectStore } from "./saved-session-record.js";

function diagnostic(message: string): void {
  process.stderr.write(`[cotal-claude/structured] ${message}\n`);
}

function dispatcherFor(read: () => StructuredSeat, canSwitchMode: boolean, native: NativeDispatcher, mcp: McpDispatcher): CommandDispatcher {
  return {
    targets: new Set(["command"]), images: true,
    native,
    mcp,
    list: () => read().list(),
    prepare: () => read()?.prepare(),
    dispatch: (command: AgentCommand) => read().dispatch(command),
    turn: (turn: AgentTurn) => read().turn(turn),
    interrupt: (handle) => read().interrupt(handle),
    // Before the seat opens no turn runs.
    running: () => read()?.running(),
    usage: () => read().usage(),
    setModel: (model, variant) => read().setModel(model, variant),
    listModelChoices: signal => read().listModelChoices(signal),
    options: {
      options: () => read().options.options(),
      ...(canSwitchMode ? { setOption: (id, value) => read().changeOption(id, value) } : {}),
      watchOptions: (changed) => read().options.watchOptions(changed),
    },
  };
}

function checkInitialization(reply: Record<string, unknown>, plan: StructuredLaunchPlan): void {
  const refusal = structuredHandshakeRefusal(reply, plan.permissionMode, plan.permissionFallback);
  if (refusal) throw new StructuredRefused(refusal);
}

async function waitForCotalTools(transport: ClaudeStructuredTransport): Promise<void> {
  const end = Date.now() + 20_000;
  do {
    const { mcpServers } = await transport.ask({ subtype: "mcp_status" });
    if (!Array.isArray(mcpServers)) break;
    if (mcpServers.some((server) => {
      const row = record(server);
      return row?.name === "cotal" && row.status === "connected";
    })) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
  } while (Date.now() < end);
  throw new Error("Claude Code did not connect its Cotal tool server.");
}

async function runStructuredHost(): Promise<void> {
  const path = process.env[STRUCTURED_PLAN_ENV];
  if (!path) throw new Error("Structured Claude Code did not receive launch material.");
  const plan = JSON.parse(readFileSync(path, "utf8")) as StructuredLaunchPlan;
  delete process.env[STRUCTURED_PLAN_ENV];
  const control = controlFromEnv();
  if (!control) throw new Error("Structured Claude Code did not receive its Manager control endpoint.");
  const config = { ...configFromEnv(), connector: "claude" };
  scrubLaunchMaterial();
  let seat: StructuredSeat | undefined;
  // The launch pins the session id in the plan and names it in the session-state file, so the seat
  // proves its session as soon as its control socket listens.
  const pinned = plan.args.indexOf("--session-id");
  const named = plan.sessionId ?? (pinned >= 0 ? plan.args[pinned + 1] : undefined);
  const threadId = named ?? randomUUID();
  const extensions = structuredExtensions(threadId, process.cwd());
  const tasks = structuredTasks(threadId);
  const childEnv = structuredChildEnv(plan);
  const sessions = await bindStructuredSessionReads(process.cwd(), childEnv,
    join(import.meta.dirname, "structured-session-reader.mjs"), threadId, () => seat?.checkpointInputs()).catch(() => undefined);
  let transport: ClaudeStructuredTransport | undefined;
  /** The session Claude Code's own last frame of the main conversation named. */
  let spoken: string | undefined;
  const seatFile = seatMcpFromEnv(process.env);
  const native = structuredNative(async (request) => {
    if (!seat || !transport) throw new Error("The structured Claude Code seat is not ready.");
    return transport.ask(request);
  }, async () => seat?.options.permissionMode(), sessions, extensions, tasks, seatFile, plan.folderSettings);
  const askSeat = async (request: { subtype: string } & Record<string, unknown>): Promise<Record<string, unknown>> => {
    if (!seat || !transport) throw new Error("The structured Claude Code seat is not ready.");
    return transport.ask(request);
  };
  // Saved create needs the last mcp_status read to have returned an inventory list.
  const mcp = claudeMcp({ ask: askSeat, row: native.mcpRow, savedRow: native.savedRow, live: native.mcpLive, complete: native.mcpComplete,
    exclusive: plan.args.includes("--strict-mcp-config"),
    ...(seatFile ? { saved: seatFile } : { noSaved: seatMcpAbsence(process.env)! }) });
  const commands = dispatcherFor(() => seat!, (config.fixedOptions?.[PERMISSION_MODE_ID]?.length ?? 0) > 1, native, {
    cells: mcp.cells,
    apply: async (r) => { try { return await mcp.apply(r); } finally { native.changed(); } },
  });
  // A structured seat is always one Cotal launched, so its own launch env carries the consent.
  const agent = new MeshAgent(config, undefined, { commands, withholdProcessCwd: true, mcpConsent: launchConsent(process.env),
    naming: claudeNaming(process.env, plan.model) });
  let events: StructuredEvents | undefined;
  let tools: Awaited<ReturnType<typeof startStructuredTools>> | undefined;
  let controlServer: ReturnType<typeof startControlServer> | undefined;
  let stopping = false;
  let settle!: () => void;
  const stopped = new Promise<void>((resolve) => { settle = resolve; });
  const close = (reason?: string): void => {
    if (stopping) return;
    stopping = true;
    if (reason) { diagnostic(reason); process.exitCode = 1; }
    seat?.close();
    controlServer?.close();
    tools?.close();
    void (async () => {
      try {
        await transport?.close();
        if (events) {
          let timeout: NodeJS.Timeout | undefined;
          await Promise.race([events.drain(), new Promise<void>((resolve) => { timeout = setTimeout(resolve, 2_000); })]);
          clearTimeout(timeout);
        }
      } finally {
        await agent.stop().catch(() => {});
        settle();
      }
    })().catch(() => { process.exitCode = 1; settle(); });
  };
  const stop = (): void => close();
  registerOnceExit(stop);
  const fatal = (): void => close("The structured session could not settle its native work.");
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  agent.on("error", () => {});
  const savedConversation = (): ClaudeHeldSession => {
    const cwd = process.cwd();
    const store = claudeProjectStore(cwd, childEnv);
    if (!store) throw new Error("Claude conversation folder could not be verified");
    const file = lstatSync(join(store.project, `${threadId}.jsonl`), { throwIfNoEntry: false });
    // Like the terminal connector, report the session without a file before the first turn. A reopened one has had turns.
    if (!file || (file.isFile() && file.size === 0)) return { id: threadId, unused: plan.sessionId === undefined && !seat?.used };
    // The Manager checks who else may write the folder and the file before it stops the quiesced seat, and names what it finds.
    const [, transcript] = reopenArgs({ name: config.name, space: config.space, lifecycleUid: config.lifecycleUid,
      cwd, reopenSession: threadId, folderWriterGap: () => undefined }, childEnv, true);
    return { id: threadId, transcript };
  };
  const askSleep = <T>(answer: (of: MeshAgent, session: typeof savedConversation, busy: undefined, background: ClaudeBackground) => T): T | { ok: false; reason: string } => {
    if (process.platform === "win32") return { ok: false, reason: "sleep quiesce is not supported by this connector" };
    if (stopping || !seat) return { ok: false, reason: "Claude session is not ready" };
    const busy = seat.sleepRefusal();
    return busy ? { ok: false, reason: busy } : answer(agent, savedConversation, undefined, tasks.background());
  };
  try {
    controlServer = startControlServer(agent, control, async () => ({}), { onShutdown: stop, onSession: () => threadId, sessionConfirmed: () => spoken === threadId,
      onQuiesce: () => askSleep(quiesceClaudeSession),
      onSleepCheck: () => askSleep(checkClaudeSleep),
      onUnquiesce: async () => {
        await unquiesceClaudeSession(agent, () => seat?.resumeAfterQuiesce());
        return { ok: true };
      },
    });
    await once(controlServer, "listening");
    tools = await startStructuredTools(agent, config, dirname(path), plan);
    if (stopping) { tools.close(); return; }
    transport = new ClaudeStructuredTransport(plan.bin, [...plan.args, ...(named ? [] : ["--session-id", threadId]), "--mcp-config", tools.path], childEnv,
      (frame) => { if (typeof frame.session_id === "string" && frame.parent_tool_use_id == null) spoken = frame.session_id; extensions.observe(frame); tasks.observe(frame); seat?.frame(frame); }, (error) => close(error.message));
    const reply = await transport.initialize(structuredSystemText(plan, briefing(config, "claude-code")));
    checkInitialization(reply, plan);
    recordAnsweredFork(process.env);
    await waitForCotalTools(transport);
    if (stopping) return;
    if (eventPlaneArmed(config)) events = new StructuredEvents(agent, config, threadId, () => diagnostic("The structured event stream could not publish its next frame."));
    const prompts = new StructuredPrompts(agent, transport, fatal);
    seat = new StructuredSeat(agent, transport, prompts, threadId, events, fatal, native.changed, extensions.invalidate);
    seat.open(reply, plan.prompt);
    void agent.start().catch(fatal);
    await agent.waitUntilConnected();
    await stopped;
  } catch (error) {
    close(error instanceof Error && (error instanceof StructuredRefused || error.message === "Claude Code did not connect its Cotal tool server.")
      ? error.message : "Could not start the structured Claude Code session.");
  } finally {
    await stopped;
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
  }
}

const [mode, path] = process.argv.slice(2);
void (mode === "--tool-bridge" && path ? runStructuredToolsProxy(path) : runStructuredHost()).catch(() => {
  diagnostic("Could not start the structured Claude Code session.");
  process.exitCode = 1;
});
