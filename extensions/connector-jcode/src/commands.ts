/**
 * The Jcode seat's own commands on its `agent` endpoint (SPEC 13.22): Jcode's native session
 * operations, `/plan`, `/fast`, the stop for a running turn, the owner's own turns, the owner's
 * session steers, what Jcode reports of its context, the switch of its model and effort, and a
 * truthful `unimplemented` refusal for `options`.
 *
 * `clear` is not offered. Jcode answers it with a session status of `attached`, which the host's
 * turn tracking reads as a busy session, so the seat would stop taking messages after it.
 * `/compact mode` (`SetCompactionMode`) is internal to Jcode's TUI and not exposed on the Harness
 * API, Jcode's `soft_interrupt` has no expected-turn guard, so it serves `session-steer` and not
 * `steer`, and Jcode interactive
 * sessions have no tool approval gate or agent mode.
 */
import { HarnessError, type JcodeClient } from "@1jehuang/jcode-sdk";
import type { CommandEntry, CommandTarget } from "@cotal-ai/core";
import { CommandRefused, type AgentCommand, type AgentTurn, type CommandDispatcher } from "@cotal-ai/connector-core";
import type { HostTurnState } from "./host-turns.js";
import { jcodeModelChoices, servesJcodeModelChoices } from "./model-choices.js";
import { switchJcodeModel } from "./model-switch.js";
import { jcodeNativeControls } from "./native-controls.js";
import { buildJcodePlanPrompt } from "./plan-prompt.js";
import { jcodeSessionSteer } from "./session-steer.js";
import { jcodeUsage } from "./usage.js";

type Session = Pick<JcodeClient, "cancel" | "compact" | "rewind" | "renameSession" | "request"> & {
  supports?: JcodeClient["supports"];
  on?: JcodeClient["on"];
  instanceHome?: string;
};

interface NativeCommand {
  readonly description: string;
  readonly inputHint?: string;
  readonly requiresRuntimeCommands?: true;
  readonly startsTurn?: true;
  run(client: Session, sessionId: string, args: string): Promise<unknown>;
}

export const JCODE_OPTIONS_UNSUPPORTED = "Jcode interactive sessions have no approval gate or agent mode";
const COMPACT_MODE_REFUSAL = "Jcode's Harness API does not expose /compact mode (SetCompactionMode is internal to Jcode's TUI); compact takes no arguments";
const FAST_ARGS = new Set(["on", "fast", "priority", "ultra", "ultrafast", "ultra-fast", "off", "flex", "auto", "status", "show"]);

const refuse = (message: string): never => {
  throw new CommandRefused("failed-precondition", message);
};

async function runFastCommand(host: { turnActive?: boolean }, client: Session, sessionId: string, args: string): Promise<string> {
  if (typeof client.supports !== "function" || !client.supports("runtime_commands")) {
    refuse("this Jcode bridge runs no runtime commands");
  }
  if (host.turnActive) refuse("Jcode changes fast mode between turns; ask again when this turn ends");
  if (args !== "" && !FAST_ARGS.has(args)) refuse("fast takes on, ultra, off, priority, flex, auto, or status");
  const request = { req: "runtime_command", session_id: sessionId, command: "fast", ...(args ? { args: [args] } : {}) };
  const reply = (await client.request(request as unknown as Parameters<JcodeClient["request"]>[0])) as unknown as Record<string, unknown>;
  if (reply.ev === "error") refuse(String(reply.message || "Jcode refused fast mode"));
  if (reply.ev !== "runtime_command_result") throw new Error("Jcode did not answer fast");
  const tier = (reply.data as { service_tier?: unknown } | null)?.service_tier;
  return typeof tier === "string" && tier !== "" ? `Fast mode: ${tier}` : "Fast mode: off";
}

function buildCommandMap(
  host: { turnActive?: boolean },
  startTurn: (turn: AgentTurn) => Promise<void>,
): Map<string, NativeCommand> {
  return new Map<string, NativeCommand>(Object.entries({
    compact: {
      description: "Compact the conversation so far to free context. Jcode refuses when there is too little to compact.",
      run: (client, sessionId, args) => {
        if (!args) return client.compact(sessionId);
        if (args === "mode" || /^mode\s/u.test(args)) refuse(COMPACT_MODE_REFUSAL);
        return refuse("Jcode's compact takes no arguments");
      },
    },
    rewind: {
      description: "Keep the first N messages of the conversation and drop the rest.",
      inputHint: "message number",
      run: (client, sessionId, args) =>
        /^[1-9]\d*$/.test(args) ? client.rewind(sessionId, Number(args)) : refuse("rewind needs a message number, 1 or more"),
    },
    rename: {
      description: "Name this session, or restore its generated title with --clear.",
      inputHint: "session name or --clear",
      run: (client, sessionId, args) =>
        args === "--clear" ? client.renameSession(sessionId) : args ? client.renameSession(sessionId, args) : refuse("rename needs a name, or --clear"),
    },
    plan: {
      description: "Draft a structured plan without editing files, optionally for a named goal.",
      inputHint: "optional goal",
      startsTurn: true,
      run: (_client, _sessionId, args) => startTurn({ text: buildJcodePlanPrompt(args), images: [] }),
    },
    fast: {
      description: "Show or change fast mode (service tier) for this session.",
      inputHint: "on, ultra, off, priority, flex, auto, or status",
      requiresRuntimeCommands: true,
      run: (client, sessionId, args) => runFastCommand(host, client, sessionId, args),
    },
  } satisfies Record<string, NativeCommand>));
}

export type JcodeCommandHost = Pick<
  HostTurnState,
  | "client"
  | "sessionId"
  | "turnActive"
  | "driving"
  | "reconnecting"
  | "tokenUsage"
  | "provider"
  | "model"
  | "contextWindow"
  | "nativeWatch"
  | "ownDaemon"
  | "sessionSteerChanged"
  | "sessionSteerHold"
  | "replyLost"
  | "jcodeRelease"
  | "historyPoints"
  | "jcodeHome"
  | "cotalMcpTools"
> & Partial<Pick<HostTurnState, "stopping">>;

/** `host` is the host's turn state, read at each call: a bridge recovery replaces its client.
 *  `startTurn` runs the owner's turn; the host binds it once its turn closures exist. `idle` is
 *  called when a model switch or a native rename releases the session, so the host drives what
 *  waited for it. `cwd` is the seat's working folder, which bounds the saved sessions its native
 *  controls show. */
export function jcodeCommands(
  host: JcodeCommandHost,
  startTurn: (turn: AgentTurn) => Promise<void>,
  idle: () => void = () => {},
  cwd: string = process.cwd(),
): CommandDispatcher {
  const native = jcodeNativeControls(host as never, cwd, idle);
  const modelChoices = jcodeModelChoices(host);
  const commands = buildCommandMap(host, startTurn);
  // The host sets its daemon check at each launch. A host with none has no daemon to prove.
  const sessionSteer = jcodeSessionSteer(host, {
    reason: () => (host.ownDaemon ? host.ownDaemon.reason() : "the connector cannot yet say which daemon it launched"),
    release: () => host.ownDaemon?.release(),
  });
  host.sessionSteerChanged = sessionSteer.changed;
  host.sessionSteerHold = sessionSteer;
  const hasRuntimeCommands = (): boolean => typeof host.client?.supports === "function" && host.client.supports("runtime_commands");

  return {
    targets: new Set<CommandTarget>(["command"]),
    images: true,
    native,
    sessionSteer: sessionSteer.dispatcher,
    options: { unsupported: () => JCODE_OPTIONS_UNSUPPORTED },
    turn: (turn) => startTurn(turn),
    usage: async () => jcodeUsage(host.provider, host.tokenUsage, host.contextWindow, host.model),
    setModel: (model, variant) => switchJcodeModel(host, model, variant, idle),
    get listModelChoices() { return servesJcodeModelChoices(host.jcodeRelease) ? modelChoices : undefined; },
    async list(): Promise<CommandEntry[]> {
      const runtimeSupported = hasRuntimeCommands();
      return [...commands]
        .filter(([, c]) => !c.requiresRuntimeCommands || runtimeSupported)
        .map(([name, c]) => ({ name, target: "command", description: c.description, ...(c.inputHint ? { inputHint: c.inputHint } : {}) }));
    },
    async dispatch({ name, args }: AgentCommand) {
      const command = commands.get(name);
      if (!command) throw new CommandRefused("not-found", `Jcode has no command named "${name}"`);
      const { client, sessionId } = host;
      if (!client || !sessionId || host.reconnecting) throw new CommandRefused("failed-precondition", "Jcode's session is not ready");
      let answer: unknown;
      try {
        answer = await command.run(client, sessionId, args.trim());
      } catch (e) {
        if (e instanceof CommandRefused) throw e;
        if (e instanceof HarnessError && e.code === "invalid_request") refuse(e.message);
        if (!command.startsTurn) native.changed();
        throw e;
      }
      if (!command.startsTurn) native.changed();
      return typeof answer === "string" && answer !== "" ? { output: answer } : undefined;
    },
    async interrupt() {
      const { client, sessionId, turnActive } = host;
      if (!client || !sessionId || !turnActive) return "idle";
      await client.cancel(sessionId);
      return "interrupted";
    },
  };
}
