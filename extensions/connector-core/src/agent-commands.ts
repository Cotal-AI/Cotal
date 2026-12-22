/**
 * An agent's own harness commands and skills on its `agent` endpoint (SPEC 13.22): the `commands`,
 * `command`, `command-cancel`, `command-state`, `turn`, `turn-now`, `queue`, `queue-move`, `interrupt` and `usage` handlers,
 * the queue between a `command` or `turn` request and the connector's next idle turn, and which of
 * them the agent's presence says it serves.
 *
 * A command or turn starts only while no turn runs, which only the connector can see, so the
 * connector takes each queued one with {@link CommandQueue.dispatchNext}.
 */
import type { McpDispatcher } from "./mcp-lane.js";
import { randomBytes } from "node:crypto";
import type { SentAdmission } from "./sent-store.js";
import type { SteerDispatcher } from "./steer-lane.js";
import type { SessionSteerDispatcher } from "./session-steer-lane.js";
import type { OptionDispatcher } from "./option-lane.js";
import type { NativeDispatcher } from "./native-lane.js";
import type { TurnImageStore } from "./turn-image-store.js";
import { KeyTable, TurnNowStep, type TurnNowLane } from "./turn-now-keys.js";
import { moveQueue, queueObserver, readQueue } from "./queue-move.js";
import {
  AGENT_COMMAND_MESSAGE_MAX, AGENT_COMMAND_STATE_DETAIL, AGENT_CONTRACTS, EpEnvelopeError, fitCommandEntries,
  type CommandEntry, type CommandIdInput, type CommandInput, type CommandOutput, type CommandState, type CommandStateOutput, type CommandTarget,
  type CommandsOutput, type EpErrorCode, type EpPrincipalCommandDef, type EpPrincipalServeContext, type FirstCommand, type InterruptOutput,
  type ModelChoice, type PresenceAgentEndpoint, type QueueMoveOutput, type SetModelOutput, type TurnImage, type TurnInput, type TurnNowInput, type TurnNowOutput, type UsageOutput,
} from "@cotal-ai/core";

/** A `commands` or `usage` reply waits at most this long for the harness. */
export const COMMAND_LIST_MS = 10_000;
/** How many commands and turns may wait at once. The first command a launch handed the agent counts
 *  while it is held, so at most this many plus the one taken are not ended. */
export const MAX_QUEUED_COMMANDS = 8;
/** How many ended commands the agent remembers. An older id is `not-found`. */
export const ENDED_COMMANDS_KEPT = 32;
/** How long a first command waits for a harness that runs no commands yet, such as Claude Code
 *  before its command mod connects. Then it is refused with the harness's cause. */
export const FIRST_COMMAND_READY_MS = 60_000;
const FIRST_COMMAND_POLL_MS = 250;

/** One command a caller asked this agent to run. `args` is empty when the caller sent none. */
export interface AgentCommand {
  readonly target: CommandTarget;
  readonly name: string;
  readonly args: string;
}

/** A turn the agent's owner asked for: their own words and the images they attached. `id` is the id
 *  `turn` answered with, which the read-back store keeps the turn under (SPEC 13.22): a connector that
 *  can tie it to the run its mapper displays reports that run with {@link MeshAgent.reportSentRun}. */
export interface AgentTurn {
  readonly text: string;
  readonly images: readonly TurnImage[];
  readonly id?: string;
}

/** What a harness reports about its context window and cost. */
export type AgentUsage = Omit<Extract<UsageOutput, { supported: true }>, "supported">;

/** Lists and starts commands on a connector's harness. */
export interface CommandDispatcher {
  /** The kinds of command the harness runs. Empty: it runs none, and `commands` answers
   *  `supported: false`. */
  readonly targets: ReadonlySet<CommandTarget>;
  /** Why the harness runs no commands now, or undefined while it does. While it names a cause,
   *  `commands` and `usage` answer `supported: false`, and `command`, `turn` and `interrupt` are
   *  `unimplemented` with that cause. Without it, the harness always runs them. */
  unsupported?(): string | undefined;
  /** Confirmed cause for local status. Never forward the free-form refusal from `unsupported`. */
  commandIssue?(): "claude-mod-version-mismatch" | undefined;
  /** Called once when the endpoint opens. The dispatcher calls `changed` each time what
   *  {@link unsupported} answers may have changed, and the agent then republishes the commands its
   *  presence says it serves. */
  watch?(changed: () => void): void;
  /** True while {@link unsupported} names a cause the harness is expected to clear on its own, such as
   *  an extension that has not connected yet. The agent shows no `agentEndpoint` presence for it, up
   *  to {@link FIRST_COMMAND_READY_MS}, so a caller that reads the first card does not take a false that
   *  is about to change for a final one. Call `changed` when it turns false. Without it, never.
   *  Not part of the connector authoring contract; a connector outside this repository must not rely on it yet. */
  awaiting?(): boolean;
  /** Called once when the lane opens, with a function that closes it for good while the agent stays
   *  connected, for a harness that will run nothing more: every queued command and turn ends
   *  refused `unavailable` with `reason`. After that, each later `command`, `turn`, `interrupt` and
   *  `queue-move` that reaches the closed-lane row in SPEC 13.22's order is refused `unavailable`
   *  with the reason: the rows above that row still answer first, and the rows below it are not
   *  reached. So a `queue-move` repeat that still matches its binding gets its first answer, and a
   *  `command`, `turn` or `interrupt` while {@link unsupported} names a cause stays
   *  `unimplemented`. A taken command stays taken. Without it, the lane closes only when the agent
   *  stops. A dispatcher with {@link running} cannot have it: the lane throws. A connector does not
   *  call `close` from inside {@link unsupported}. */
  closer?(close: (reason: string) => void): void;
  /** Every command and skill the harness runs now, each named as {@link dispatch} names it. A
   *  rejection is the caller's error reply. */
  list(): Promise<CommandEntry[]>;
  /** Start the command, resolving once the harness accepted it. A command that runs the model runs as
   *  a turn of its own, and some, such as OpenCode's `goal clear`, run no turn. Resolve with `output`
   *  when the harness answered text the owner should read; the agent keeps it on `sent-item`, which
   *  only the owner reads, and never on the event channel (SPEC 13.22). Throw
   *  {@link CommandRefused} when the harness refused it and nothing started; any other throw leaves
   *  the outcome unknown. */
  dispatch(command: AgentCommand): Promise<void | { readonly output?: string }>;
  /** The connector publishes an owner's turn as a user message on the seat's event channel, as
   *  Claude Code does. The agent's read-back store marks such turns `published` (SPEC 13.22). */
  readonly publishesTurns?: boolean;
  /** Stop the turn the harness is running, resolving once the harness answered: `interrupted` when it
   *  stopped one, `idle` when none ran. The connector then ends that turn as it ends one its user
   *  stopped, so the next queued command can start. Without it, `interrupt` is `unimplemented`. A
   *  throw leaves the outcome unknown. With `handle`, from {@link running}, it stops that turn only and
   *  answers `idle` when another turn or none runs; {@link CommandRefused} then says the harness did
   *  not accept the stop and nothing changed. */
  interrupt?(handle?: unknown): Promise<InterruptOutput["state"]>;
  /** The connector's handle of the turn the harness runs now, undefined when none runs. With it,
   *  `interrupt` and `turn`, the agent serves `turn-now`. */
  running?(): unknown;
  /** Start a turn on the owner's words, which the harness takes as its user's own message, resolving
   *  once the harness accepted it. Throw {@link CommandRefused} when the harness refused it and
   *  nothing started. Without it, `turn` is `unimplemented`. */
  turn?(turn: AgentTurn): Promise<void>;
  /** The harness takes images with a turn. Without it, a `turn` with images is `unimplemented`. */
  readonly images?: boolean;
  /** Where this connector holds a turn's images, for a harness whose prompt carries text only and
   *  that reads no file the connector could write. The session reads them back through its own
   *  Cotal tools, and a host offers `cotal_turn_images` to a connection whose dispatcher has one. */
  readonly turnImages?: TurnImageStore;
  /** What the harness reports now. A field it has not reported yet is absent. Without it, or while
   *  {@link unsupported} names a cause, `usage` answers `supported: false`. */
  usage?(): Promise<AgentUsage>;
  /** Switch the model the harness runs from its next turn, `model` undefined for the one it runs now,
   *  and its variant, `undefined` to leave the variant to the harness. Resolves once the harness took the
   *  switch, with the model it runs from its next turn, as the harness names it, and the variant it
   *  runs, absent when it names none. Throw {@link CommandRefused} when the harness refused it and
   *  nothing changed; any other throw leaves the model unknown. Without it, `set-model` is
   *  `unimplemented`. */
  setModel?(model: string | undefined, variant: string | undefined): Promise<SetModelOutput>;
  /** Selectable model and variant IDs from this live harness, without provider configuration. */
  listModelChoices?(signal: AbortSignal): Promise<ModelChoice[]>;
  /** Caller-safe reason the live catalog is unsupported, independent of model switching. */
  modelChoicesUnsupported?(): string | undefined;
  /** What the connector provides to serve `steer` (SPEC 13.22): its map from a displayed run to the
   *  native turn and the harness's own guarded hand-over. A connector serves it only with a native
   *  expected-turn guard and native evidence that a success means the words were enqueued and that a
   *  refusal means they were not. Without it, `steer` is `unimplemented`. */
  readonly steer?: SteerDispatcher;
  /** What the connector provides to serve `session-steer` (SPEC 13.22, revision 18): one hand-over
   *  of the owner's words to the harness session, answered at the first native signal. A connector
   *  provides at most one of `steer` and `sessionSteer`. Without it, `session-steer` is
   *  `unimplemented`. */
  readonly sessionSteer?: SessionSteerDispatcher;
  /** What the connector provides to serve `options` and `set-option` (SPEC 13.22): fresh reads of the
   *  harness's settings, and writes it checks against its own state when it sends. Without it, both
   *  are `unimplemented`. */
  readonly options?: OptionDispatcher;
  /** What the connector provides to serve `native-controls`, `native-action` and
   *  `native-action-state` (SPEC 13.22, revision 11): the kinds it reads as closed typed rows, the
   *  actions it carries out on them, and its change signal. Served only where the mesh authenticates
   *  the owner. Without it, all three are `unimplemented`. */
  readonly native?: NativeDispatcher;
  /** What the connector provides to serve `mcp-templates`, `mcp-change` and `mcp-change-state`
   *  (SPEC 13.22, revision 18). Served only where the mesh authenticates the owner over TLS or loopback.
   *  Without it, all three are `unimplemented`. */
  readonly mcp?: McpDispatcher;
}

/** The harness refused a command, and nothing started. */
export class CommandRefused extends Error {
  constructor(readonly code: "not-found" | "failed-precondition", message: string) {
    super(message);
    this.name = "CommandRefused";
  }
}

/** What {@link CommandQueue.dispatchNext} did: nothing was queued, the harness accepted the command,
 *  it did not, or another call's take was in flight, so this call took nothing. */
export type CommandDispatch = "empty" | "dispatched" | "failed" | "busy";

/** The connector's side of the queue. */
export interface CommandQueue {
  /** How many commands are queued. */
  readonly queued: number;
  /** The next one is the owner's `turn-now` words, which go before any waiting message too. */
  readonly ownerFirst: boolean;
  /** Take the oldest queued command and hand it to the dispatcher. At most one is taken at a time. A
   *  call made while another call's take is in flight takes nothing: it answers when that take settles,
   *  `empty` if nothing is queued then, else `busy`, and the connector checks the harness is free
   *  before it calls again. With nothing queued it answers `empty` at once. */
  dispatchNext(): Promise<CommandDispatch>;
}

export interface CommandLane extends CommandQueue {
  readonly handlers: EpPrincipalCommandDef[];
  /** Refuse every queued command as `unavailable`, and refuse every later `command`. A taken command
   *  stays taken, and its dispatch still ends it. */
  close(): void;
  /** Why the lane refuses work, cut to the message bound, or undefined while it is open. */
  closed(): string | undefined;
  /** Call `changed` when the connector closes the lane while the agent stays connected, so presence
   *  stops offering what it refuses. A close before this call is read from {@link closed}. */
  onClosed(changed: () => void): void;
  /** Hold a turn its Manager admitted with attachments (SPEC 13.23.3). It counts toward
   *  {@link MAX_QUEUED_COMMANDS} and `command-state` reports it `held`, but no take starts it until
   *  {@link release}. `ended` hears the final state the turn reaches, held or not. Throws the refusal
   *  `turn` would answer, and holds nothing then. */
  hold(turn: { readonly text: string; readonly images: readonly TurnImage[] }, ended: (state: CommandState) => void): string;
  /** Make a held turn `queued`, last in the line. False when `id` is not held. */
  release(id: string): boolean;
  /** End a held turn `refused`, `failed-precondition`, with `message`. False when `id` is not held. */
  refuseHeld(id: string, message: string): boolean;
}

export interface Entry {
  readonly id: string;
  readonly job: { readonly command: AgentCommand } | { readonly turn: AgentTurn };
  state: CommandState;
  unlisted?: boolean;
}

const B32 = "abcdefghijklmnopqrstuvwxyz234567";
const refused = (code: EpErrorCode, message: string) => new EpEnvelopeError(code, message, undefined, "not-executed");
const what = (e: Entry) => ("turn" in e.job ? "the turn" : `the ${e.job.command.target} "${e.job.command.name}"`);

function cut(text: string, max: number): string {
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join("")}…`;
}

/** Mark `e` taken, hand it to the dispatcher, and end it with what the harness did: started when it
 *  accepted, refused when it refused, unknown when it failed in another way. A command's answer goes
 *  to `answered` before the entry ends, so a reader that sees `started` can already read it. */
async function runEntry(e: Entry | undefined, dispatcher: CommandDispatcher | undefined, end: (e: Entry, state: CommandState) => void, taken: (e: Entry) => void, answered: (e: Entry, output: string) => void = () => {}): Promise<CommandDispatch> {
  if (!e) return "empty";
  taken(e);
  try {
    if ("turn" in e.job) await dispatcher!.turn!({ ...e.job.turn, id: e.id });
    else {
      const out = await dispatcher!.dispatch(e.job.command);
      if (out && typeof out.output === "string" && out.output !== "") answered(e, out.output);
    }
    end(e, { kind: "started" });
    return "dispatched";
  } catch (err) {
    const message = String((err as Error)?.message ?? err);
    end(e, err instanceof CommandRefused
      ? { kind: "refused", code: err.code, message: cut(message, AGENT_COMMAND_MESSAGE_MAX) }
      : { kind: "unknown", code: "internal", message: cut(`the harness failed, so ${what(e)} may have started: ${message}`, AGENT_COMMAND_MESSAGE_MAX) });
    return "failed";
  }
}

/**
 * The lane's one-take rule. A call made while a take is in flight takes nothing, whatever is queued.
 * It answers once that take settles, so a connector that calls again in a loop waits on the harness
 * and does not spin: `empty` if nothing was queued when the take settled, else `busy`, so the
 * connector checks again that the harness is free before the next take. The answer is the queue at
 * settlement, sampled before any code that runs after the take, so a take started from the first
 * call's continuation does not change it. `closed` answers it too, with `empty` once close has
 * refused everything queued. The guard is set before `take` enters the dispatcher, so a dispatcher
 * that calls back from inside its own dispatch is an overlapping call too.
 */
function takeGate(queuedCount: () => number, take: () => Promise<CommandDispatch>, closed: Promise<void>, stopping: () => Promise<void> | undefined): () => Promise<CommandDispatch> {
  // The take in flight, which resolves with the queue length at the moment the take settled.
  let inFlight: Promise<number> | undefined;
  let closedNow = false;
  void closed.then(() => { closedNow = true; });
  return async () => {
    // A `turn-now` stop in flight: nothing starts until it answers, so it never stops what starts.
    const stop = stopping();
    if (stop) {
      await Promise.race([stop, closed]);
      return closedNow || queuedCount() === 0 ? "empty" : "busy";
    }
    if (inFlight) {
      const atSettlement = await Promise.race([inFlight, closed.then(() => 0)]);
      return closedNow || atSettlement === 0 ? "empty" : "busy";
    }
    if (queuedCount() === 0) return "empty";
    let settle!: (queued: number) => void;
    inFlight = new Promise<number>((resolve) => { settle = resolve; });
    try {
      // The entry is taken before this returns, as a connector closing the lane right after expects.
      return await take();
    } finally {
      inFlight = undefined;
      settle(queuedCount());
    }
  };
}

function within<T>(work: () => Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer within ${ms / 1000} s`)), ms); });
  return Promise.race([Promise.resolve().then(work), late]).finally(() => clearTimeout(timer));
}

/** The `agent` endpoint commands a dispatcher serves now, as presence shows them (SPEC §6). It never
 *  claims more than the handlers serve: `interrupt`, `turn`, `usage` and `setModel` only while {@link
 *  CommandDispatcher.unsupported} names no cause, and `images` only with `turn`. A `closed` lane
 *  serves no `interrupt`, `turn`, `images` or `turnNow`. */
export function servedCommands(dispatcher: CommandDispatcher | undefined, closed = false): PresenceAgentEndpoint {
  const now = dispatcher !== undefined && dispatcher.unsupported?.() === undefined;
  const turn = now && !closed && typeof dispatcher.turn === "function";
  const interrupt = now && !closed && typeof dispatcher.interrupt === "function";
  return {
    interrupt,
    turn,
    images: turn && dispatcher.images === true,
    usage: now && typeof dispatcher.usage === "function",
    setModel: now && typeof dispatcher.setModel === "function",
    ...(turn && interrupt && typeof dispatcher.running === "function" ? { turnNow: true as const } : {}),
  };
}

/** An agent never runs a command on itself, stops its own turn or switches its own model, whatever
 *  its row. */
export function notSelf(ctx: EpPrincipalServeContext, what: string): void {
  if (ctx.caller.owner === ctx.principal.owner && ctx.caller.actor === ctx.principal.actor)
    throw refused("permission-denied", `an agent never ${what}`);
}

async function listCommands(dispatcher: CommandDispatcher | undefined): Promise<CommandsOutput> {
  if (!dispatcher || dispatcher.targets.size === 0 || dispatcher.unsupported?.() !== undefined) return { supported: false };
  let listed: unknown;
  try {
    listed = await within(() => dispatcher.list(), COMMAND_LIST_MS);
  } catch (e) {
    throw refused("unavailable", `the harness did not list its commands: ${(e as Error).message}`);
  }
  return { supported: true, commands: fitCommandEntries(listed, dispatcher.targets) };
}

async function readUsage(dispatcher: CommandDispatcher | undefined): Promise<UsageOutput> {
  if (!dispatcher?.usage || dispatcher.unsupported?.() !== undefined) return { supported: false };
  let got: AgentUsage;
  try {
    got = await within(() => dispatcher.usage!(), COMMAND_LIST_MS);
  } catch (e) {
    throw refused("unavailable", `the harness did not report its usage: ${(e as Error).message}`);
  }
  return { supported: true, ...(got?.context ? { context: got.context } : {}), ...(got?.cost ? { cost: got.cost } : {}) };
}

/** What the lane tells an observer, the read-back store: each item it accepted, before the reply that
 *  names its id, and each state change after. `admit` answers false when the observer can take no
 *  more, and the lane then refuses the request. */
export interface LaneObserver {
  admit(item: SentAdmission): boolean;
  state(id: string, state: CommandState): void;
  /** A command answered with `output`. */
  output?(id: string, output: string): void;
  reordered?(): void;
  reorderPublish?(): void;
  cursor?(): number;
  canReorder?(): boolean;
}

/** Where a `turn-now` item stands, and how many `turn-now` items start before it while it is queued. */
function placeOf(e: Entry | undefined, priority: readonly Entry[]): ReturnType<TurnNowLane["place"]> {
  const kind = e?.state.kind;
  return { where: kind === "started" || kind === "taken" ? kind : "queued", ahead: e ? Math.max(0, priority.indexOf(e)) : 0 };
}

function remove(entries: Entry[], entry: Entry): void {
  const index = entries.indexOf(entry);
  if (index >= 0) entries.splice(index, 1);
}

function turnNow(ctx: EpPrincipalServeContext, dispatcher: CommandDispatcher | undefined, closed: string | undefined, step: TurnNowStep): Promise<TurnNowOutput> {
  notSelf(ctx, "gives itself a turn");
  const args = ctx.request.args!;
  const cause = dispatcher?.unsupported?.();
  if (!servedCommands(dispatcher).turnNow)
    throw refused("unimplemented", `this agent's connector cannot stop its running turn for the owner's words now${cause !== undefined ? `: ${cause}` : ""}`);
  if (args.id !== undefined) {
    if (args.text !== undefined || args.images !== undefined) throw refused("bad-request", "turn-now takes an id or text and images");
  } else {
    const hasImages = Array.isArray(args.images) && args.images.length > 0;
    if (hasImages && !dispatcher!.images) throw refused("unimplemented", "this agent's harness takes no images");
    if (args.text === "" && !hasImages) throw refused("bad-request", "a turn needs text or an image");
  }
  if (closed !== undefined) throw refused("unavailable", closed);
  return step.take({ envelopeId: ctx.request.id, input: args as unknown as TurnNowInput, deadlineMs: ctx.request.deadlineMs, receivedAt: ctx.receivedAtMonotonicMs });
}

function runCommand(ctx: EpPrincipalServeContext, dispatcher: CommandDispatcher | undefined, enqueue: (job: Entry["job"]) => CommandOutput): CommandOutput {
  notSelf(ctx, "runs a command on itself");
  const input = ctx.request.args as unknown as CommandInput;
  if (!dispatcher || dispatcher.targets.size === 0) throw refused("unimplemented", "this agent's connector runs no commands or skills");
  const cause = dispatcher.unsupported?.();
  if (cause !== undefined) throw refused("unimplemented", `this agent's connector runs no commands now: ${cause}`);
  if (!dispatcher.targets.has(input.target)) throw refused("unimplemented", `this agent's connector runs no ${input.target}s`);
  return enqueue({ command: { target: input.target, name: input.name, args: input.args ?? "" } });
}

/** Throws the refusal of a turn the harness cannot take now, as `turn` answers it. */
function checkTurn(dispatcher: CommandDispatcher | undefined, text: string, images: readonly TurnImage[]): void {
  if (!dispatcher?.turn) throw refused("unimplemented", "this agent's connector takes no turn from its owner");
  const cause = dispatcher.unsupported?.();
  if (cause !== undefined) throw refused("unimplemented", `this agent's connector takes no turn now: ${cause}`);
  if (images.length && !dispatcher.images) throw refused("unimplemented", "this agent's harness takes no images");
  if (text === "" && !images.length) throw refused("bad-request", "a turn needs text or an image");
}

function queueTurn(ctx: EpPrincipalServeContext, dispatcher: CommandDispatcher | undefined, enqueue: (job: Entry["job"]) => CommandOutput): CommandOutput {
  notSelf(ctx, "gives itself a turn");
  const input = ctx.request.args as unknown as TurnInput;
  const images = input.images ?? [];
  checkTurn(dispatcher, input.text, images);
  return enqueue({ turn: { text: input.text, images } });
}

async function interrupt(ctx: EpPrincipalServeContext, dispatcher: CommandDispatcher | undefined, closed: string | undefined): Promise<InterruptOutput> {
  notSelf(ctx, "interrupts its own turn");
  if (!dispatcher?.interrupt) throw refused("unimplemented", "this agent's connector cannot interrupt a turn");
  const cause = dispatcher.unsupported?.();
  if (cause !== undefined) throw refused("unimplemented", `this agent's connector cannot interrupt a turn now: ${cause}`);
  if (closed !== undefined) throw refused("unavailable", closed);
  try {
    return { state: await dispatcher.interrupt() };
  } catch (e) {
    throw new EpEnvelopeError("internal", `the harness failed, so the turn may have been interrupted: ${String((e as Error)?.message ?? e)}`, undefined, "unknown");
  }
}

function waitForFirstCommand(dispatcher: CommandDispatcher, entry: Entry, release: (cause?: string) => void): void {
  const deadline = Date.now() + FIRST_COMMAND_READY_MS;
  const timer = setInterval(() => {
    const cause = entry.state.kind === "queued" ? dispatcher.unsupported?.() : undefined;
    if (cause !== undefined && Date.now() < deadline) return;
    clearInterval(timer);
    release(cause);
  }, FIRST_COMMAND_POLL_MS);
  timer.unref?.();
}

/** The lane's command table. It lives beside the lane rather than inside it because it is a mapping
 *  from command name to an already-built operation, and nothing in it decides lane state. `isClosed`
 *  is a getter rather than a value: `turn-now` and `interrupt` are answered against whether the lane
 *  is closed at the moment of the call, not at the moment the table was built. It gives the reason a
 *  closed lane refuses with, undefined while it is open. */
function laneHandlers(deps: {
  dispatcher: CommandDispatcher | undefined;
  enqueue: (job: Entry["job"], now?: boolean) => CommandOutput;
  cancel: (input: CommandIdInput) => CommandStateOutput;
  known: (id: string) => Entry;
  step: TurnNowStep;
  order: Parameters<typeof readQueue>[1];
  moveKeys: KeyTable<QueueMoveOutput>;
  isClosed: () => string | undefined;
}): EpPrincipalCommandDef[] {
  const { dispatcher, enqueue, cancel, known, step, order, moveKeys, isClosed } = deps;
  return [
    { command: "commands", contract: AGENT_CONTRACTS.commands, handler: () => listCommands(dispatcher) },
    { command: "command", contract: AGENT_CONTRACTS.command, handler: (ctx) => runCommand(ctx, dispatcher, enqueue) },
    { command: "command-cancel", contract: AGENT_CONTRACTS["command-cancel"], handler: (ctx) => cancel(ctx.request.args as unknown as CommandIdInput) },
    { command: "command-state", contract: AGENT_CONTRACTS["command-state"], handler: (ctx) => ({ state: known((ctx.request.args as unknown as CommandIdInput).id).state }) },
    { command: "turn", contract: AGENT_CONTRACTS.turn, handler: (ctx) => queueTurn(ctx, dispatcher, enqueue) },
    { command: "turn-now", contract: AGENT_CONTRACTS["turn-now"], handler: (ctx) => turnNow(ctx, dispatcher, isClosed(), step) },
    { command: "queue", contract: AGENT_CONTRACTS.queue, handler: (ctx) => readQueue(ctx, order) },
    { command: "queue-move", contract: AGENT_CONTRACTS["queue-move"], handler: (ctx) => {
      notSelf(ctx, "reorders its own queue");
      return moveQueue(ctx, order, moveKeys);
    } },
    { command: "interrupt", contract: AGENT_CONTRACTS.interrupt, handler: (ctx) => interrupt(ctx, dispatcher, isClosed()) },
    { command: "usage", contract: AGENT_CONTRACTS.usage, handler: () => readUsage(dispatcher) },
  ];
}

/** `first` is the command the launch handed this agent. It is queued before any other, under the
 *  id its spawn named, and waits until the harness runs commands. */
export function createCommandLane(dispatcher: CommandDispatcher | undefined, onQueued: () => void, first?: FirstCommand, observer?: LaneObserver): CommandLane {
  if (dispatcher?.closer && dispatcher.running) throw new TypeError("a connector that serves turn-now cannot close its command lane");
  const entries = new Map<string, Entry>();
  const ended: string[] = [];
  // Why the lane refuses work, undefined while it is open, and who hears that it closed.
  let closed: string | undefined;
  let onClosed: (() => void) | undefined;
  const order = {
    observer: queueObserver(observer), line: [] as Entry[], priority: [] as Entry[],
    launch: undefined as Entry | undefined, held: undefined as Entry | undefined,
    known, closed: () => closed, takesTurns: () => !!dispatcher?.turn && dispatcher.unsupported?.() === undefined,
    pending: (id: string): boolean => step.pending(id),
  };
  const moveKeys = new KeyTable<QueueMoveOutput>();
  // Turns admitted with attachments and not yet released, which no take reaches, and who hears how
  // each such turn ends.
  const holding: Entry[] = [];
  const endWatch = new Map<string, (state: CommandState) => void>();

  // `turn-now` items first, in the order they came, then the rest in theirs.
  const queued = (): Entry[] => [...order.priority, ...order.line.filter((entry) => entry !== order.held)];
  // What the cap counts: every entry waiting, the held first command and the held turns included.
  const waiting = (): number => order.priority.length + order.line.length + holding.length;
  function known(id: string): Entry {
    const e = entries.get(id);
    if (!e) throw refused("not-found", `command ${id} is not known to this agent`);
    return e;
  }
  function leaveQueue(entry: Entry): void {
    remove(order.priority, entry);
    remove(order.line, entry);
    remove(holding, entry);
  }
  function end(e: Entry, state: CommandState): void {
    leaveQueue(e);
    e.state = state;
    observer?.state(e.id, state);
    ended.push(e.id);
    while (ended.length > ENDED_COMMANDS_KEPT) entries.delete(ended.shift()!);
    const watch = endWatch.get(e.id);
    endWatch.delete(e.id);
    watch?.(state);
  }
  function taken(e: Entry): void {
    leaveQueue(e);
    e.state = { kind: "taken" };
    observer?.state(e.id, e.state);
  }
  const admission = (id: string, job: Entry["job"], held = false): SentAdmission => ("turn" in job
    ? { kind: "turn", id, text: job.turn.text, images: job.turn.images.length, published: dispatcher?.publishesTurns === true, ...(held ? { held: true as const } : {}) }
    : { kind: "command", id, target: job.command.target, name: job.command.name, args: job.command.args });

  function seed(f: FirstCommand): void {
    const e: Entry = { id: f.id, job: { command: { target: f.target, name: f.name, args: f.args ?? "" } }, state: { kind: "queued" } };
    entries.set(e.id, e);
    order.launch = e;
    order.line.push(e);
    // The seeded command is item 1 of the store, also when it is refused at once.
    e.unlisted = observer?.admit(admission(e.id, e.job)) === false;
    const refuse = (message: string): void => end(e, { kind: "refused", code: "failed-precondition", message: cut(message, AGENT_COMMAND_MESSAGE_MAX) });
    if (!dispatcher || dispatcher.targets.size === 0) return refuse("this agent's connector runs no commands or skills");
    if (!dispatcher.targets.has(f.target)) return refuse(`this agent's connector runs no ${f.target}s`);
    if (dispatcher.unsupported?.() === undefined) return;
    order.held = e;
    waitForFirstCommand(dispatcher, e, (cause) => {
      order.held = undefined;
      if (e.state.kind !== "queued") return;
      if (cause !== undefined) return refuse(`the harness ran no commands within ${FIRST_COMMAND_READY_MS / 1000} s: ${cause}`);
      if (!e.unlisted) {
        order.observer?.reordered();
        order.observer?.reorderPublish();
      }
      onQueued();
    });
  }
  if (first) seed(first);

  /** `held` puts a turn among the held turns, where only {@link release} moves it on. */
  function enqueue(job: Entry["job"], now = false, held = false): CommandOutput {
    if (closed !== undefined) throw refused("unavailable", closed);
    if (waiting() >= MAX_QUEUED_COMMANDS) throw refused("resource-exhausted", `${MAX_QUEUED_COMMANDS} commands and turns are already queued`);
    let id: string;
    do id = Array.from(randomBytes(26), (b) => B32[b & 31]).join(""); while (entries.has(id));
    // The store gives the item its `n` before the reply names the id, so an item the caller never
    // heard about is still listed.
    if (observer && !observer.admit(admission(id, job, held))) {
      throw refused("resource-exhausted", "this agent's read-back store has used its sequence numbers; it takes nothing more until it restarts");
    }
    const entry: Entry = { id, job, state: { kind: held ? "held" : "queued" } };
    entries.set(id, entry);
    (held ? holding : now ? order.priority : order.line).push(entry);
    if (!now && !held) onQueued();
    return { id };
  }

  function hold(turn: { readonly text: string; readonly images: readonly TurnImage[] }, ended: (state: CommandState) => void): string {
    checkTurn(dispatcher, turn.text, turn.images);
    const { id } = enqueue({ turn: { text: turn.text, images: turn.images } }, false, true);
    endWatch.set(id, ended);
    return id;
  }
  function heldEntry(id: string): Entry | undefined {
    const e = entries.get(id);
    return e?.state.kind === "held" ? e : undefined;
  }
  function release(id: string): boolean {
    const e = heldEntry(id);
    if (!e) return false;
    remove(holding, e);
    e.state = { kind: "queued" };
    order.line.push(e);
    observer?.state(e.id, e.state);
    onQueued();
    return true;
  }
  function refuseHeld(id: string, message: string): boolean {
    const e = heldEntry(id);
    if (!e) return false;
    end(e, { kind: "refused", code: "failed-precondition", message: cut(message, AGENT_COMMAND_MESSAGE_MAX) });
    return true;
  }

  function promote(id: string): (() => void) | undefined {
    const e = known(id);
    if (e.state.kind !== "queued")
      throw new EpEnvelopeError("conflict", `item ${id} is ${e.state.kind}, so it cannot be moved in the queue`,
        [{ kind: AGENT_COMMAND_STATE_DETAIL, state: e.state }], "not-executed");
    if (!("turn" in e.job)) throw refused("failed-precondition", `item ${id} is a command; turn-now takes a queued turn`);
    if (order.priority.includes(e)) return undefined;
    remove(order.line, e);
    order.priority.push(e);
    if (!order.observer) return undefined;
    const observed = order.observer;
    observed.reordered();
    return () => observed.reorderPublish();
  }

  const step = new TurnNowStep({
    running: () => dispatcher!.running!(),
    stop: (handle) => dispatcher!.interrupt!(handle),
    isRefusal: (e) => e instanceof CommandRefused,
    enqueue: (text, images) => enqueue({ turn: { text, images } }, true).id,
    promote,
    place: (id) => placeOf(entries.get(id), order.priority),
    answered: onQueued,
  });
  /** Take the oldest queued entry, hand it to the dispatcher, and end it with what the harness did. */
  const take = (): Promise<CommandDispatch> => runEntry(queued()[0], dispatcher, end, taken, (e, output) => observer?.output?.(e.id, output));
  // Settles on close, so a call waiting on a take that never settles still answers.
  let closing!: () => void;
  const closed$ = new Promise<void>((resolve) => { closing = resolve; });
  const gate = takeGate(() => queued().length, take, closed$, () => step.stopping());

  function cancel({ id }: CommandIdInput): CommandStateOutput {
    const e = known(id);
    if (e.state.kind === "queued" || e.state.kind === "held") end(e, { kind: "cancelled" });
    else if (e.state.kind !== "cancelled")
      throw new EpEnvelopeError("conflict", `command ${id} is ${e.state.kind}, so it can no longer be cancelled`,
        [{ kind: AGENT_COMMAND_STATE_DETAIL, state: e.state }], "not-executed");
    return { state: e.state };
  }
  function shut(reason: string, endQueued: (e: Entry) => string): void {
    closed = cut(reason, AGENT_COMMAND_MESSAGE_MAX);
    for (const e of entries.values())
      if (e.state.kind === "queued" || e.state.kind === "held") end(e, { kind: "refused", code: "unavailable", message: endQueued(e) });
    closing();
  }
  // Every refusal after the close gives the reason as `shut` cut it.
  dispatcher?.closer?.((reason) => { if (closed === undefined) { shut(reason, () => closed!); onClosed?.(); } });

  return {
    handlers: laneHandlers({ dispatcher, enqueue, cancel, known, step, order, moveKeys, isClosed: () => closed }),
    get queued() {
      return queued().length;
    },
    get ownerFirst() {
      return order.priority.length > 0;
    },
    dispatchNext: gate,
    closed: () => closed,
    onClosed: (changed) => { onClosed = changed; },
    hold,
    release,
    refuseHeld,
    close: () => shut("this agent is stopping", (e) => `the agent stopped before ${what(e)} started`),
  };
}
