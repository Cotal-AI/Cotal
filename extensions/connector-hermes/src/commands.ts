/**
 * The Hermes seat's side of its `agent` endpoint (SPEC 13.22): the owner's turns, run in the
 * gateway's operator chat as the user's own words, images included; the gateway's slash commands and
 * skill commands the operator chat may run, each run there as `/<name> <args>`; the stop for the
 * Cotal messages and turns in progress; the operator chat's context window and cost; and, on a
 * managed profile, the model and reasoning effort the whole gateway runs. A workflow's steps run in
 * the same operator chat, behind the owner's turns.
 */
import { AGENT_CONTRACTS, AGENT_MODEL_CHOICE_VARIANTS_MAX, type CommandEntry, type CommandTarget, type InterruptOutput, type ModelChoice, type SetModelOutput } from "@cotal-ai/core";
import { CommandRefused, OptionRefused, type AgentUsage, type CommandDispatcher, type MeshAgent } from "@cotal-ai/connector-core";
import { GatewayRefused, type BridgeServer } from "./bridge.js";
import { turnFailure } from "./hermes-hooks.js";

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;

/** The usage the adapter answered, checked field by field: a field it left out stays out. */
function usageOf(data: Record<string, unknown>): AgentUsage {
  const { context, cost } = data as { context?: { used?: unknown; size?: unknown }; cost?: { amount?: unknown; currency?: unknown } };
  const usage: AgentUsage = {};
  if (context !== undefined) {
    if (!isCount(context.used) || !isCount(context.size)) throw new Error(`the gateway answered an invalid context: ${JSON.stringify(context)}`);
    usage.context = { used: context.used, size: context.size };
  }
  if (cost !== undefined) {
    if (typeof cost.amount !== "number" || !Number.isFinite(cost.amount) || typeof cost.currency !== "string")
      throw new Error(`the gateway answered an invalid cost: ${JSON.stringify(cost)}`);
    usage.cost = { amount: cost.amount, currency: cost.currency };
  }
  return usage;
}

/** The commands the adapter listed, checked entry by entry. */
function entriesOf(data: Record<string, unknown>): CommandEntry[] {
  if (!Array.isArray(data.commands)) throw new Error(`the gateway answered no command list: ${JSON.stringify(data).slice(0, 200)}`);
  return data.commands.map((e: unknown) => {
    const { name, target, description, inputHint } = (e ?? {}) as Record<string, unknown>;
    if (typeof name !== "string" || (target !== "command" && target !== "skill"))
      throw new Error(`the gateway listed an invalid command: ${JSON.stringify(e).slice(0, 200)}`);
    return {
      name,
      target,
      ...(typeof description === "string" && description ? { description } : {}),
      ...(typeof inputHint === "string" && inputHint ? { inputHint } : {}),
    };
  });
}

/** The bridge starts after the agent. A launched adopted profile switches only the operator chat;
 *  a managed profile can change defaults for the entire gateway. */
export function hermesCommands(bridge: () => BridgeServer | undefined, opts: { managedProfile?: boolean; adoptedProfile?: boolean } = {}): CommandDispatcher {
  const live = (): BridgeServer => {
    const b = bridge();
    if (!b) throw new Error("the Hermes bridge is not started");
    return b;
  };
  return {
    targets: new Set<CommandTarget>(["command", "skill"]),
    async list() {
      return entriesOf(await live().ask("commands"));
    },
    // Hermes runs a skill command by its slash name, as it does a command.
    async dispatch({ target, name, args }) {
      const listed = entriesOf(await live().ask("commands"));
      if (!listed.some((c) => c.target === target && c.name === name))
        throw new CommandRefused("not-found", `Hermes lists no ${target} named "${name}" for its operator chat`);
      if (target === "command" && (name === "compact" || name === "resume")) {
        return runSessionCommand(live(), name, args);
      }
      await live().submitTurn(args ? `/${name} ${args}` : `/${name}`);
    },
    prepare: () => live().beforeTurn(),
    images: true,
    turn: ({ text, images }) => live().submitTurn(text, images),
    async interrupt(): Promise<InterruptOutput["state"]> {
      const gateway = live();
      if (gateway.quiet) return "idle";
      const { state } = await gateway.ask("interrupt");
      if (state !== "interrupted" && state !== "idle") throw new Error(`the gateway answered an unknown interrupt state: ${JSON.stringify(state)}`);
      return state;
    },
    async usage() {
      return usageOf(await live().ask("usage"));
    },
    ...(opts.managedProfile || opts.adoptedProfile ? {
      setModel: (model: string | undefined, variant: string | undefined) => switchModel(live(), model, variant),
    } : {}),
    ...(opts.managedProfile ? {
      listModelChoices: async (signal: AbortSignal) => modelChoices(await live().ask("model_choices", undefined, signal)),
      options: busyOptions(live),
    } : {}),
  };
}

async function runSessionCommand(bridge: BridgeServer, name: string, args: string): Promise<{ output: string }> {
  try {
    const { output } = await bridge.ask("session_command", { name, args });
    if (typeof output !== "string") throw new Error("Hermes did not confirm the command");
    return { output };
  } catch (e) {
    if (e instanceof GatewayRefused) throw new CommandRefused(e.code === "not-found" ? "not-found" : "failed-precondition", e.message);
    throw e;
  }
}

const BUSY_CHOICES = [{ value: "queue", name: "Queue" }, { value: "steer", name: "Steer" }, { value: "interrupt", name: "Interrupt" }] as const;

function busyOptions(live: () => BridgeServer): NonNullable<CommandDispatcher["options"]> {
  let notify: (() => void) | undefined;
  const valid = (value: unknown): value is string => BUSY_CHOICES.some((choice) => choice.value === value);
  return {
    async options() {
      const { mode } = await live().ask("busy_mode");
      if (!valid(mode)) throw new Error("Hermes did not report its busy input mode");
      return { supported: true, options: [{
        id: "busy-input-mode", name: "Busy input mode", type: "select", value: mode, applies: "now", choices: BUSY_CHOICES,
        description: "Session only. Resets to the profile default when the gateway restarts.",
      }] };
    },
    async setOption(id, value) {
      if (id !== "busy-input-mode") throw new OptionRefused("Hermes has no such option", "not-found");
      if (!valid(value)) throw new OptionRefused("Use queue, steer or interrupt", "bad-request");
      try {
        if ((await live().ask("busy_mode", { mode: value })).mode !== value) throw new Error("Hermes did not confirm the busy input mode");
      } catch (e) {
        if (e instanceof GatewayRefused) throw new OptionRefused(e.message, e.code);
        throw e;
      }
      notify?.();
    },
    watchOptions(changed) { notify = changed; },
  };
}

/** Project the bridge's gateway-level effort settings alongside each selectable model. */
function modelChoices({ models, efforts }: Record<string, unknown>): ModelChoice[] {
  const valid = AGENT_CONTRACTS["set-model"].input.validate;
  if (!Array.isArray(models) || !Array.isArray(efforts) || efforts.length > AGENT_MODEL_CHOICE_VARIANTS_MAX ||
    efforts.some((variant) => typeof variant !== "string" || !valid({ variant })))
    throw new Error("the gateway answered invalid model choices");
  const variants = [...new Set<string>(efforts)];
  return [...new Set<unknown>(models)].map((model) => {
    if (typeof model !== "string" || !valid({ model })) throw new Error("the gateway answered an invalid model ID");
    return { model, variants };
  });
}

/** Switch the managed gateway or the adopted operator chat and return what Hermes resolves. */
async function switchModel(bridge: BridgeServer, model: string | undefined, variant: string | undefined): Promise<SetModelOutput> {
  let ran: Record<string, unknown>;
  try {
    ran = await bridge.ask("model", { ...(model !== undefined ? { model } : {}), ...(variant !== undefined ? { variant } : {}) });
  } catch (e) {
    if (e instanceof GatewayRefused && e.code !== "bad-request") throw new CommandRefused(e.code, e.message);
    throw e;
  }
  if (typeof ran.model !== "string" || !ran.model || (ran.variant !== undefined && typeof ran.variant !== "string"))
    throw new Error(`the gateway answered an invalid model: ${JSON.stringify(ran).slice(0, 200)}`);
  return { model: ran.model, ...(typeof ran.variant === "string" ? { variant: ran.variant } : {}) };
}

/** How long a step the gateway refused waits before it is offered again. */
const STEP_RETRY_MS = 30_000;

/** Hand the workflow steps waiting for this seat to the operator chat as one turn, whose end is theirs
 *  whatever the seat's other chats do. They count as shown before the hand-over, because the turn can
 *  end in the same read as its answer. Returns whether the gateway took them. */
async function giveSteps(agent: Pick<MeshAgent, "peekPendingTurns" | "commitSurfacedTurns" | "unsurfaceTurns" | "endRunTurns">, bridge: BridgeServer): Promise<"taken" | "refused" | "none"> {
  await bridge.beforeTurn();
  const steps = bridge.idle() ? agent.peekPendingTurns() : undefined;
  if (!steps) return "none";
  agent.commitSurfacedTurns(steps.goalIds, { endsApart: true });
  try {
    await bridge.submitTurn(steps.text, [], (end) => agent.endRunTurns(steps.goalIds, turnFailure(end)));
    return "taken";
  } catch (e) {
    process.stderr.write(`[cotal-hermes] a workflow step was not taken: ${(e as Error).message}\n`);
    // Any other error leaves open whether the gateway started the turn, so it is not handed over twice.
    if (e instanceof CommandRefused) agent.unsurfaceTurns(steps.goalIds);
    return "refused";
  }
}

/** The owner's queued turns, and behind them a workflow's steps, start one at a time, each only once
 *  the gateway has no Cotal message or turn in progress: the gateway's own busy handling would
 *  interrupt a turn in progress. The returned wake dispatches until nothing waits or the bridge is not
 *  idle. */
export function drainWhileIdle(agent: Pick<MeshAgent, "dispatchNextCommand" | "peekPendingTurns" | "commitSurfacedTurns" | "unsurfaceTurns" | "endRunTurns">, bridge: () => BridgeServer | undefined, stepRetryMs = STEP_RETRY_MS): () => void {
  let draining = false;
  const drain = (): void => {
    const b = bridge();
    if (draining || !b?.idle()) return;
    draining = true;
    void (async () => {
      try {
        while (b.idle()) {
          if ((await agent.dispatchNextCommand()) !== "empty") continue;
          if (!agent.peekPendingTurns()) return;
          if ((await giveSteps(agent, b)) !== "refused") continue;
          setTimeout(drain, stepRetryMs).unref();
          return;
        }
      } finally {
        draining = false;
      }
    })();
  };
  return drain;
}
