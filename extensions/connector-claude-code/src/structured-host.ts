import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  MeshAgent, briefing, configFromEnv, launchConsent, controlFromEnv, eventPlaneArmed, registerOnceExit, scrubLaunchMaterial, startControlServer,
  type AgentCommand, type AgentTurn, type CommandDispatcher, type McpDispatcher, type NativeDispatcher,
} from "@cotal-ai/connector-core";
import { PERMISSION_MODE_ID, STRUCTURED_PLAN_ENV, structuredChildEnv, type StructuredLaunchPlan } from "./structured-launch.js";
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

/** What the agent is told where Claude runs without the folder's own settings. Nothing else shows it that rules are missing. */
const WITHOUT_FOLDER_SETTINGS = `Cotal couldn't verify that the person accepted this folder in Claude Code. Claude Code started without project and local settings, including their deny and ask rules, and without what else the folder brings: its CLAUDE.md and rules, skills, agents, commands, hooks and MCP servers. If your work depends on one of them, say so. The person can open Claude Code in this folder and accept it there. In a repository Cotal also asks Git which folders belong to it, so Git has to be installed. Both are checked again when you are started again.`;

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
  try {
    controlServer = startControlServer(agent, control, async () => ({}), { onShutdown: stop, onSession: () => threadId });
    await once(controlServer, "listening");
    tools = await startStructuredTools(agent, config, dirname(path), plan);
    if (stopping) { tools.close(); return; }
    transport = new ClaudeStructuredTransport(plan.bin, [...plan.args, ...(named ? [] : ["--session-id", threadId]), "--mcp-config", tools.path], childEnv,
      (frame) => { extensions.observe(frame); tasks.observe(frame); seat?.frame(frame); }, (error) => close(error.message));
    const reply = await transport.initialize([briefing(config, "claude-code"), ...(plan.folderSettings === false ? [WITHOUT_FOLDER_SETTINGS] : [])].join("\n\n"));
    checkInitialization(reply, plan);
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
