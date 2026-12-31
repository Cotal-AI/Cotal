import { randomUUID } from "node:crypto";
import { reportedCondition, type CommandEntry, type CommandTarget, type ModelChoice, type SetModelOutput } from "@cotal-ai/core";
import { CommandRefused, OptionRefused, formatInjection, type AgentCommand, type AgentTurn, type CommandDispatcher, type InboxItem, type MeshAgent, type OptionValue } from "@cotal-ai/connector-core";
import { StructuredOptions, setStructuredModel, structuredCommands, structuredModelChoices, structuredUsage } from "./structured-commands.js";
import { claudeFailure } from "./failure-condition.js";
import { ClaudeControlRefused, ClaudeFrameTooLarge, STRUCTURED_FRAME_BYTES, record, type ClaudeStructuredTransport } from "./structured-transport.js";
import type { StructuredEvents, StructuredRunEvents } from "./structured-events.js";
import { usageOutput } from "./usage-output.js";
import type { StructuredPrompts } from "./structured-prompts.js";
import { recordPermissionMode } from "./session-state.js";
import { structuredSkills } from "./structured-skills.js";

const ACK_MS = 8_000;
const TERMINAL_MS = 8_000;
const COMPACT_MS = 90_000;
/** What the messages of one turn may add up to. A larger message gets a turn of its own. */
const INBOX_MAX_CHARS = 16_000;
/** Whether Claude Code's input takes a text. The rest of its frame stays far under 1 KB. */
const fitsFrame = (text: string): boolean => Buffer.byteLength(JSON.stringify(text)) <= STRUCTURED_FRAME_BYTES - 1_024;
const MAX_CHECKPOINT_INPUTS = 256;
type Frame = Record<string, unknown>;
type Compact = { manual: boolean; finish(output: string | undefined): void };
type Turn = {
  uuid: string;
  sent?: string;
  event?: StructuredRunEvents;
  compact?: Compact;
  delivered: readonly string[];
  /** The role requests among them, once Claude Code has them. The turn answers for them until it ends. */
  requests?: readonly string[];
  /** The run turns and the once task this turn carries. */
  goals: readonly string[];
  acknowledged: boolean;
  terminal: boolean;
  interrupted: boolean;
  ack: { resolve(): void; reject(error: Error): void };
  timer?: NodeJS.Timeout;
  /** Claude Code's name for a refused model call, on the answer it writes in the call's place. */
  refusal?: unknown;
  /** Why the turn failed, or why Claude Code is trying a call again. */
  condition?: ReturnType<typeof reportedCondition>;
  stopped?: () => void;
};

/** Whether this frame says that Claude Code took the message. It reports the message as `started` at once.
 *  The copy of the message that it writes too comes only when the model's first answer begins, which can
 *  take minutes. */
function took(frame: Frame, uuid: string): boolean {
  return frame.type === "command_lifecycle" ? frame.command_uuid === uuid && frame.state === "started"
    : frame.type === "user" && frame.uuid === uuid && frame.isReplay === true;
}

/** Exactly one native foreground turn, including the interval between stop ack and terminal. */
export class StructuredSeat implements CommandDispatcher {
  readonly targets: ReadonlySet<CommandTarget> = new Set(["command"]);
  readonly images = true;
  readonly options: StructuredOptions;
  private ready = false;
  private dead = false;
  private driving = false;
  /** A wake that came while the seat was already looking for its next turn, which may have missed it. */
  private woken = false;
  private changing = false;
  /** The last turn's end is still being recorded. That ends every run turn handed over by then, so no other one starts before it. */
  private ending = false;
  private turnState?: Turn;
  private entries: CommandEntry[] = [];
  private models: ModelChoice[] | undefined;
  private pullHint = false;
  /** Whether this process has sent the conversation a turn. */
  used = false;
  /** The launch's first message, until it is sent. */
  private first?: string;
  private readonly terminals = new Set<string>();
  private completedInputs: ReadonlySet<string> = new Set();
  private skills?: ReturnType<typeof structuredSkills>;

  constructor(private readonly agent: MeshAgent, private readonly transport: ClaudeStructuredTransport,
    private readonly prompts: StructuredPrompts, private readonly threadId: string,
    private readonly events: StructuredEvents | undefined, private readonly fatal: () => void, private readonly nativeChanged: () => void,
    private readonly invalidateExtensions: () => void) {
    this.options = new StructuredOptions(transport.ask, agent.config.fixedOptions, (mode) => recordPermissionMode(process.env, mode));
  }

  open(initialized: Frame, first?: string): void {
    this.first = first;
    this.entries = structuredCommands(initialized.commands);
    this.models = structuredModelChoices(initialized.models);
    this.options.observe(initialized.current_permission_mode);
    this.ready = true;
    this.skills = structuredSkills(initialized, this.transport.askSkills,
      () => !this.agent.quiesced && !this.dead && !this.turnState && !this.changing && !this.ending, this.invalidateExtensions);
    this.skills?.start();
    this.agent.on("command", this.kick);
    this.agent.on("wake", this.kick);
    this.agent.on("incoming", this.kick);
    this.agent.on("mention-wake", this.mention);
    this.kick();
  }

  /** The exact input IDs of settled turns, only while this seat is idle. The reference changes
   * after each successful turn so an in-flight reader can discard an older selection. */
  checkpointInputs(): ReadonlySet<string> | undefined {
    if (!this.ready || this.dead || this.turnState || this.changing) return undefined;
    return this.completedInputs;
  }

  sleepRefusal(): string | undefined {
    if (!this.ready || this.dead) return "Claude session is not ready";
    if (this.turnState || this.ending) return "Claude turn is active";
    if (this.changing) return "an owner's change is in flight";
    if (this.first !== undefined || this.driving) return "Claude is preparing its next turn";
    return undefined;
  }

  /** Recheck work after rollback, including a mention that arrived while the gate was raised. */
  resumeAfterQuiesce(): void { this.kick(); }

  list = async () => this.entries;
  usage = () => structuredUsage(this.transport.ask);

  async listModelChoices(signal: AbortSignal): Promise<ModelChoice[]> {
    signal.throwIfAborted();
    if (!this.ready || this.dead || this.models === undefined) throw new Error("Claude Code did not report a model catalog for this seat.");
    return this.models;
  }

  async dispatch(command: AgentCommand): Promise<{ output: string }> {
    if (command.target !== "command" || !this.entries.some((entry) => entry.name === command.name)) throw new CommandRefused("not-found", "Claude Code does not serve that command.");
    if (command.args) throw new CommandRefused("failed-precondition", "This Claude Code command takes no arguments.");
    if (command.name === "compact") return this.compact();
    if (command.name === "reload-plugins") return this.reloadPlugins();
    if (command.name === "cost") {
      const result = await this.transport.ask({ subtype: "get_session_cost" });
      return { output: typeof result.text === "string" ? result.text : "Claude Code did not report its session cost." };
    }
    return { output: usageOutput(await this.usage()) };
  }

  private async reloadPlugins(): Promise<{ output: string }> {
    if (this.turnState || this.changing || this.dead) throw new CommandRefused("failed-precondition", "Wait until the current Claude Code turn ends.");
    this.changing = true;
    try { return await this.reloadActivePlugins(); }
    finally { this.changing = false; this.kick(); }
  }

  private async reloadActivePlugins(): Promise<{ output: string }> {
    const reply = await this.transport.ask({ subtype: "reload_plugins", hold_on_cache_impact: true, refuse_if_busy: true }).catch(() => {
      this.invalidateExtensions();
      throw new Error("Claude Code did not confirm plugin reload.");
    });
    if (reply.held === true) return { output: "Claude Code held plugin reload to preserve the prompt cache." };
    // The reply includes commands, not the distinct skill inventory. Wait for the next scoped init.
    this.invalidateExtensions();
    if (reply.held !== false || typeof reply.error_count !== "number" || !Number.isSafeInteger(reply.error_count) || reply.error_count < 0 ||
        !Array.isArray(reply.plugins) || !Array.isArray(reply.commands)) throw new Error("Claude Code did not confirm plugin reload.");
    const { mcpServers } = await this.transport.ask({ subtype: "mcp_status" });
    if (!Array.isArray(mcpServers) || !mcpServers.some(server => {
      const row = record(server);
      return row?.name === "cotal" && row.status === "connected";
    })) throw new Error("Claude Code did not confirm the Cotal tool connection after plugin reload.");
    return { output: reply.error_count === 0 ? "Claude Code reloaded its active plugins." : "Claude Code reported plugin reload errors." };
  }

  private async compact(): Promise<{ output: string }> {
    let finish!: Compact["finish"];
    const result = new Promise<string | undefined>((resolve) => { finish = resolve; });
    const timeout = setTimeout(() => { finish(undefined); this.fatal(); }, COMPACT_MS);
    try {
      await this.submit({ text: "/compact", images: [] }, [], { manual: false, finish });
      const output = await result;
      if (output === undefined) throw new Error("Claude Code did not confirm the Compact command.");
      return { output };
    } finally { clearTimeout(timeout); }
  }

  async setModel(model: string | undefined, variant: string | undefined): Promise<SetModelOutput> {
    if (this.turnState || this.driving || this.changing || this.dead) throw new CommandRefused("failed-precondition", "Wait until the current Claude Code turn ends.");
    this.changing = true;
    try { return await setStructuredModel(this.transport.ask, model, variant); }
    finally { this.changing = false; this.kick(); }
  }

  async changeOption(id: string, value: OptionValue): Promise<void> {
    if (this.turnState || this.driving || this.changing || this.dead) throw new OptionRefused("Wait until the current Claude Code turn ends.");
    this.changing = true;
    try { await this.options.setOption(id, value); }
    finally { this.changing = false; this.kick(); }
  }

  /** Take a changed skill list before the next queued entry. */
  prepare(): Promise<void> | undefined {
    return this.skills?.beforeTurn();
  }

  turn(turn: AgentTurn): Promise<void> {
    // Claude recognizes a leading slash as a command, even in its SDK user envelope.
    if (turn.text.trimStart().startsWith("/")) throw new CommandRefused("failed-precondition", "Use the command list for Claude Code commands.");
    return this.submit(turn, []);
  }

  /** The running turn's user UUID, once Claude Code replayed it and while no stop is asked. */
  running(): string | undefined {
    const target = this.turnState;
    return target?.acknowledged && !target.terminal && !target.interrupted ? target.uuid : undefined;
  }

  /** With `handle`, stops that turn only: the check and the interrupt frame are one step in this
   *  process, and the CLI takes frames in the order they are written, so a later turn is never hit. */
  async interrupt(handle?: unknown): Promise<"idle" | "interrupted"> {
    const target = this.turnState;
    if (!target || (handle !== undefined && target.uuid !== handle)) return "idle";
    if (target.interrupted) throw new Error("Claude Code is already stopping this turn.");
    target.interrupted = true;
    let timer: NodeJS.Timeout | undefined;
    const terminal = new Promise<void>((resolve, reject) => {
      target.stopped = resolve;
      timer = setTimeout(() => reject(new Error("Claude Code did not report the interrupted turn's terminal frame.")), TERMINAL_MS);
    });
    void terminal.catch(() => {});
    try {
      await this.transport.ask({ subtype: "interrupt" });
      await terminal;
      if (this.dead) throw new Error("Claude Code exited before the interrupt settled.");
      this.finish(target, "interrupted");
      return "interrupted";
    } catch (error) {
      if (error instanceof ClaudeControlRefused && !target.terminal) {
        target.interrupted = false;
        target.stopped = undefined;
        throw new CommandRefused("failed-precondition", "Claude Code did not accept the interrupt.");
      }
      this.fatal();
      throw error;
    } finally { clearTimeout(timer); }
  }

  frame(frame: Frame): void {
    const target = this.turnState;
    if (frame.type === "control_request") { this.prompts.request(frame, Boolean(target?.acknowledged && !target.terminal && !target.interrupted)); return; }
    if (frame.type === "control_cancel_request") { this.prompts.cancel(frame.request_id); return; }
    if (frame.session_id !== this.threadId || frame.parent_tool_use_id != null || !target) return;
    // The pinned CLI can send this boundary before it replays the command's user UUID.
    if (target.compact && !target.terminal && frame.type === "system" && frame.subtype === "compact_boundary" && record(frame.compact_metadata)?.trigger === "manual") {
      target.compact.manual = true;
      return;
    }
    // Claude Code has the message, and starts it when a turn that it runs of its own ends.
    if (frame.type === "command_lifecycle" && frame.command_uuid === target.uuid && frame.state === "queued") {
      clearTimeout(target.timer);
      return;
    }
    if (!target.acknowledged && took(frame, target.uuid)) {
      this.accept(target);
      return;
    }
    if (!target.acknowledged || target.terminal) return;
    if (frame.type === "user") this.prompts.observed(frame);
    if (frame.type !== "result") {
      this.progress(target, frame);
      target.event?.frame(frame, this.agent.config.reasoningEvents === true);
      return;
    }
    if (target.compact && frame.local_command !== "compact") return;
    if (typeof frame.uuid === "string") {
      if (this.terminals.has(frame.uuid)) return;
      this.terminals.add(frame.uuid);
      if (this.terminals.size > 512) this.terminals.delete(this.terminals.values().next().value!);
    }
    target.terminal = true;
    if (target.interrupted) target.stopped?.();
    else if (frame.subtype === "success" && frame.is_error !== true) this.finish(target, "success");
    else {
      this.explain(target, claudeFailure(target.refusal, frame.api_error_status));
      this.finish(target, "failed");
    }
  }

  /** A model call the provider refused, from the frames Claude Code writes while the turn runs: each
   *  time it tries again, and the answer that ends the trying. */
  private progress(target: Turn, frame: Frame): void {
    if (frame.type === "system" && frame.subtype === "api_retry") this.explain(target, reportedCondition("retrying", { source: frame.error, status: frame.error_status }));
    else if (frame.type === "assistant" && frame.error !== undefined) target.refusal = frame.error;
    else if (target.condition && (frame.type === "assistant" || frame.type === "stream_event")) this.explain(target, undefined);
  }

  /** Presence keeps conditions and statuses in the order they were written, so one written before the
   *  turn's end is there when the seat reads `idle`. */
  private explain(target: Turn, condition: Turn["condition"]): void {
    target.condition = condition;
    void this.agent.setCondition(condition ?? null).catch(() => {});
  }

  close(): void {
    this.dead = true;
    this.skills?.stop();
    this.agent.off("command", this.kick);
    this.agent.off("wake", this.kick);
    this.agent.off("incoming", this.kick);
    this.agent.off("mention-wake", this.mention);
    const target = this.turnState;
    if (target) {
      target.ack.reject(new Error("Claude Code disconnected before confirming the turn."));
      target.stopped?.();
      this.finish(target, "failed");
    }
  }

  private async submit(turn: AgentTurn, delivered: readonly string[], compact?: Compact, goals: readonly string[] = []): Promise<void> {
    if (!this.ready || this.dead || this.agent.quiesced || this.turnState || this.changing) throw new CommandRefused("failed-precondition", "Claude Code is not ready for a turn.");
    const uuid = randomUUID();
    let ack!: Turn["ack"];
    const accepted = new Promise<void>((resolve, reject) => { ack = { resolve, reject }; });
    void accepted.catch(() => {});
    // Compact can summarize before replaying its input. Its own deadline covers both phases.
    const timer = compact ? undefined : setTimeout(this.fatal, ACK_MS);
    const target: Turn = { uuid, sent: turn.id, event: compact ? undefined : this.events?.track(`${this.threadId}:${uuid}`), compact, delivered, goals,
      ack, timer, acknowledged: false, terminal: false, interrupted: false };
    this.turnState = target;
    this.used = true;
    const content = [
      ...(turn.text ? [{ type: "text", text: turn.text }] : []),
      ...turn.images.map((image) => ({ type: "image", source: { type: "base64", media_type: image.mimeType, data: image.data } })),
    ];
    try {
      await this.transport.send({ type: "user", uuid, session_id: this.threadId, message: { role: "user", content }, parent_tool_use_id: null });
    } catch (error) {
      if (error instanceof ClaudeFrameTooLarge) {
        this.finish(target, "failed");
        throw new CommandRefused("failed-precondition", error.message);
      }
      this.fatal();
      throw error;
    }
    await accepted;
  }

  private accept(target: Turn): void {
    target.acknowledged = true;
    clearTimeout(target.timer);
    target.event?.start();
    if (target.sent && target.event) this.agent.reportSentRun(target.sent, { threadId: this.threadId, runId: `${this.threadId}:${target.uuid}` });
    if (target.delivered.length) {
      const read = this.agent.carryRequests(target.delivered, () => this.turnState === target && !this.dead);
      target.requests = target.delivered.filter((id) => !read.includes(id));
      this.agent.drainInboxDeliveries(read);
    }
    if (target.goals.length) this.agent.commitSurfacedTurns(target.goals);
    void this.agent.setStatus("working").catch(() => {});
    target.ack.resolve();
  }

  private finish(target: Turn, outcome: "success" | "interrupted" | "failed"): void {
    clearTimeout(target.timer);
    this.prompts.finish();
    target.event?.close(outcome);
    // A turn that finished or was stopped is done with its role requests. After a failure the queue hands them out again.
    if (target.requests?.length && outcome !== "failed") this.agent.drainInboxDeliveries(target.requests);
    this.agent.releaseInFlight(target.delivered);
    if (target.goals.length && !target.acknowledged) this.agent.releaseTurns(target.goals);
    this.turnState = undefined;
    if (target.compact) {
      if (outcome === "success" && target.compact.manual) this.nativeChanged();
      target.compact.finish(outcome !== "success" ? undefined : target.compact.manual ? "Conversation compacted." : "Claude Code did not report a compaction.");
    } else if (outcome === "success" && target.acknowledged) {
      const next = new Set(this.completedInputs);
      if (next.size >= MAX_CHECKPOINT_INPUTS) next.delete(next.values().next().value!);
      next.add(target.uuid);
      this.completedInputs = next;
      this.nativeChanged();
    }
    if (!this.dead) {
      if (target.condition && outcome !== "failed") this.explain(target, undefined);
      // A turn that did not end well yields its run turns blocked with the reason, not done.
      const why = outcome === "success" ? undefined : outcome === "interrupted" ? "The turn was stopped." : target.condition?.message ?? "Claude Code ended the turn with an error.";
      this.ending = true;
      void this.agent.setStatus("idle", undefined, why).catch(() => {}).finally(() => { this.ending = false; this.kick(); });
    }
  }

  private readonly mention = (): void => { this.pullHint = true; this.kick(); };
  private readonly kick = (): void => {
    this.woken = this.driving;
    if (!this.ready || this.dead || this.agent.quiesced || this.turnState || this.driving || this.changing || this.ending) return;
    this.driving = true;
    void this.drive().then((progress) => {
      this.driving = false;
      if (!this.turnState && (this.agent.queuedCommands || progress || this.woken)) this.kick();
    }, this.fatal);
  };

  private async drive(): Promise<boolean> {
    if (this.agent.queuedCommands && await this.agent.dispatchNextCommand() !== "empty") return true;
    await this.skills?.beforeTurn();
    if (this.first !== undefined && !await this.startFirst()) return false;
    if (this.turnState || this.dead || (!this.pullHint && !this.agent.pendingWake())) return false;
    let behind = false;
    const items = await this.agent.takeChosen("automatic", (pending) => {
      const fitting: InboxItem[] = [];
      for (const item of pending) {
        const text = formatInjection([...fitting, item]);
        if (!text) continue;
        if (text.length > INBOX_MAX_CHARS) {
          // One that Claude Code's input cannot take at all stays queued, and nothing waits for it.
          if (!fitsFrame(formatInjection([item]) ?? "")) continue;
          // It goes alone, after the smaller messages before it and the run turns, and everything behind it waits too.
          behind = fitting.length > 0 || this.agent.peekPendingTurns() !== undefined;
          if (behind) break;
        }
        fitting.push(item);
      }
      return fitting;
    });
    const messages = formatInjection(items) ?? "";
    // Read once nothing is waited for any more: a run turn can come, end or pass its deadline during the wait above.
    // A large message that was taken goes now, alone, so a run turn that came meanwhile has the next turn.
    const turns = messages.length > INBOX_MAX_CHARS ? undefined : this.agent.peekPendingTurns();
    const hint = this.pullHint ? "A Cotal mention is waiting. Read it with cotal_inbox." : "";
    const text = [turns?.text, messages, hint].filter(Boolean).join("\n\n");
    // What a large message waited for can be gone by now. Nothing else would ask for it again.
    if (!text || this.turnState || this.dead) return behind;
    const keys = items.map((item) => item.recvKey);
    if (!this.agent.holdInFlight(keys)) return false;
    // A once task is handed over at most once, so its permit is taken right before the send.
    if (turns && !this.agent.claimTurns(turns.goalIds)) { this.agent.releaseInFlight(keys); return false; }
    this.pullHint = false;
    await this.submit({ text, images: [] }, keys, undefined, turns?.goalIds);
    return true;
  }

  /** Send the launch's first message ahead of any waiting mail, once the seat has joined. False while
   *  another turn holds the seat; that turn's end tries again. */
  private async startFirst(): Promise<boolean> {
    await this.agent.waitUntilConnected();
    if (this.turnState || this.dead || this.first === undefined) return false;
    const text = this.first;
    this.first = undefined;
    await this.submit({ text, images: [] }, []);
    return true;
  }
}
