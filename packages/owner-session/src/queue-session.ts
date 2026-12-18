import {
  AGENT_CMD_QUEUE, AGENT_CMD_QUEUE_MOVE, AGENT_CMD_SENT, AGENT_COMMAND_MESSAGE_MAX, AGENT_COMMAND_STATE_DETAIL,
  AGENT_QUEUE_LIMIT_DETAIL, queueMoveDefect, queueOrderDefect, sentListDefect,
  type CommandState, type QueueEntry, type QueueMoveInput, type QueueMoveOutput, type QueueMoveTarget, type QueueOutput, type SentOutput,
} from "@cotal-ai/core/agent-contract";
import { sameValue } from "./same.js";
import { CallRefused, type CallAnswer, type ProcessPin } from "./transport.js";

type EndedCommandState = Exclude<CommandState, { kind: "queued" }>;

export interface QueueAttempt {
  readonly id: string;
  readonly status: "pending" | "done" | "refused" | "unknown";
  readonly code?: string;
  readonly commandState?: { readonly id: string; readonly state: EndedCommandState };
  readonly limit?: "keys" | "sequence";
}

export interface QueueState {
  readonly order?: readonly QueueEntry[];
  readonly held?: string;
  readonly runtime?: string;
  readonly seq?: number;
  readonly stale?: string;
  readonly read?: "served" | "unserved";
  readonly edit: "ready" | "not-now" | "denied";
  readonly attempt?: QueueAttempt;
}

interface QueueHost {
  presence(): { pin?: ProcessPin; turn: boolean; seq?: number };
  generation(): number;
  call(name: string, args: Record<string, unknown>, pin: ProcessPin): Promise<CallAnswer>;
  sent(): SentOutput | undefined;
  takeSent(out: SentOutput, pin: ProcessPin): string | undefined;
  failedSent(why: string): void;
  changed(): void;
  notServed(message: string): Error;
}

const sameProcess = (left: ProcessPin | undefined, right: ProcessPin | undefined) =>
  left?.uid === right?.uid && left?.runtimeId === right?.runtimeId;
const sameOrder = (left: QueueOutput, right: QueueOutput) => left.held === right.held && sameValue(left.order, right.order);
const reason = (error: unknown) => error instanceof Error && error.message ? error.message : "the queue call failed";

function commandState(detail: Readonly<Record<string, unknown>>, input: QueueMoveInput): QueueAttempt["commandState"] {
  if (Object.keys(detail).length !== 3 || typeof detail.id !== "string") return undefined;
  if (detail.id !== input.id && (!("before" in input) || detail.id !== input.before)) return undefined;
  const state = conflictState(detail.state);
  return state ? { id: detail.id, state } : undefined;
}

/** A queue move or a late cancellation can report an item that has left the queue. */
export function conflictState(value: unknown): EndedCommandState | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const state = value as Record<string, unknown>;
  const valid = Object.keys(state).length === 1 && (state.kind === "taken" || state.kind === "started" || state.kind === "cancelled")
    || Object.keys(state).length === 3 && typeof state.message === "string" && [...state.message].length <= AGENT_COMMAND_MESSAGE_MAX
      && (state.kind === "unknown" && state.code === "internal"
        || state.kind === "refused" && ["not-found", "failed-precondition", "unavailable"].some((code) => code === state.code));
  return valid ? state as EndedCommandState : undefined;
}

function matchesSent(out: QueueOutput, sent: SentOutput | undefined): boolean {
  if (!sent || sent.runtime.id !== out.runtime.id || sent.runtime.startedAt !== out.runtime.startedAt || sent.seq !== out.seq) return false;
  const queued = sent.items.filter((item) => item.status === "queued");
  if (queued.length !== out.order.length + (out.held === undefined ? 0 : 1)) return false;
  return queued.every(({ id, kind }) => (out.held === id && kind === "command") || out.order.some((entry) => entry.id === id && entry.kind === kind));
}

function freshKey(): string {
  return Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

interface Move {
  input: QueueMoveInput;
  pin: ProcessPin;
  generation: number;
  end(error: Error): void;
}

export class QueueSession {
  active = false;
  private closed = false;
  private process: ProcessPin | undefined;
  private presenceSeq: number | undefined;
  private turn = false;
  private generation: number;
  private ticket = 0;
  private read: QueueState["read"];
  private readRuntime: string | undefined;
  private denied = false;
  private limitRuntime: string | undefined;
  private notNow = false;
  private stale: string | undefined;
  private order: QueueOutput | undefined;
  private readonly top = new Map<string, number>();
  private reading: Promise<void> | undefined;
  private move: Move | undefined;
  private attempt: QueueAttempt | undefined;

  constructor(private readonly host: QueueHost, private readonly readsMax: number) {
    this.generation = host.generation();
  }

  state(): QueueState {
    const { order, stale, attempt } = this;
    const read = this.process ? this.read : undefined;
    const edit = this.denied ? "denied" : this.turn && read === "served" && !this.notNow
      && this.limitRuntime !== this.process?.runtimeId && order && !stale ? "ready" : "not-now";
    return {
      edit, ...(read ? { read } : {}), ...(stale ? { stale } : {}), ...(attempt ? { attempt } : {}),
      ...(order ? { order: order.order.map((entry) => ({ ...entry })), runtime: order.runtime.id, seq: order.seq } : {}),
      ...(order?.held !== undefined ? { held: order.held } : {}),
    };
  }

  presence(event = false): void {
    this.credential(this.host.generation());
    const { pin, turn, seq } = this.host.presence();
    const replaced = !sameProcess(pin, this.process);
    if (replaced) {
      if (pin && pin.runtimeId !== this.readRuntime) {
        this.read = undefined;
        this.readRuntime = pin.runtimeId;
      }
      this.order = undefined;
      this.process = pin;
    }
    if (pin && seq !== undefined) this.note(pin.runtimeId, seq);
    if (replaced || seq !== this.presenceSeq || turn !== this.turn || (event && this.notNow)) {
      this.invalidate("the agent's queue may have changed");
    }
    if (event || replaced || turn !== this.turn) this.notNow = false;
    this.presenceSeq = seq;
    this.turn = turn;
  }

  credential(generation: number): void {
    if (generation <= this.generation) return;
    this.generation = generation;
    this.denied = false;
    this.notNow = false;
    this.read = undefined;
    this.order = undefined;
    this.abortMove("the credential changed; the move may or may not have happened");
    this.invalidate("the credential changed");
  }

  invalidate(why: string): void {
    this.ticket++;
    if (this.active) this.stale = why;
  }

  open(): Promise<void> {
    if (!this.active) {
      this.active = true;
      this.invalidate("the queue order has not been read");
    }
    return this.refresh();
  }

  close(): void {
    this.closed = true;
    this.abortMove("the session closed; the move may or may not have happened");
  }

  noteSent(out: SentOutput): void {
    this.note(out.runtime.id, out.seq);
    if (this.order && !matchesSent(this.order, out) && !this.stale) this.invalidate("the read-back list changed");
  }

  refresh(): Promise<void> {
    if (this.closed || !this.active) return Promise.resolve();
    return this.reading ??= Promise.resolve().then(() => this.readLoop()).finally(() => { this.reading = undefined; });
  }

  private async readLoop(): Promise<void> {
    for (let pass = 0; pass < this.readsMax; pass++) {
      this.presence();
      const { ticket, process: pin, generation } = this;
      if (this.closed || !pin) break;
      const again = await this.readPair(pin, ticket, generation);
      this.host.changed();
      if (!again && ticket === this.ticket) break;
    }
    this.host.changed();
  }

  private async readPair(pin: ProcessPin, ticket: number, generation: number): Promise<boolean> {
    let readingOrder = false;
    try {
      const sentAnswer = await this.host.call(AGENT_CMD_SENT, {}, pin);
      if (!this.answeredHere(sentAnswer, pin, generation)) {
        if (this.current(pin, generation)) this.stale = "the sent reply came from another process or credential";
        return false;
      }
      const sent = sentAnswer.data as SentOutput;
      const defect = sentListDefect(sent);
      if (defect || sent.runtime.id !== pin.runtimeId) throw new Error(defect ?? "sent named another runtime");
      this.note(sent.runtime.id, sent.seq);
      if (ticket !== this.ticket) return true;
      const problem = this.host.takeSent(sent, pin);
      if (problem) { this.stale = problem; return true; }
      if (this.denied || this.read === "unserved") return false;
      readingOrder = true;
      const answer = await this.host.call(AGENT_CMD_QUEUE, {}, pin);
      if (!this.answeredHere(answer, pin, generation)) {
        if (this.current(pin, generation)) this.stale = "the queue reply came from another process or credential";
        return false;
      }
      const out = answer.data as QueueOutput;
      const queueDefect = queueOrderDefect(out);
      if (queueDefect || out.runtime.id !== pin.runtimeId) throw new Error(queueDefect ?? "queue named another runtime");
      this.note(out.runtime.id, out.seq);
      if (ticket !== this.ticket) return true;
      this.read = "served";
      return !this.accept(out);
    } catch (error) {
      this.presence();
      if (!this.current(pin, generation) || ticket !== this.ticket) return false;
      if (error instanceof CallRefused && (!this.currentGeneration(error.generation, generation)
        || (error.process && !sameProcess(error.process, pin)))) return false;
      if (readingOrder) {
        if (error instanceof CallRefused && error.outcome === "not-executed") {
          if (error.code === "permission-denied") this.denied = true;
          if (error.code === "unimplemented" && sameProcess(error.process, pin)) this.read = "unserved";
        }
      } else {
        this.host.failedSent(reason(error));
      }
      this.stale = reason(error);
      return false;
    }
  }

  private accept(out: QueueOutput): boolean {
    if (out.seq < (this.top.get(out.runtime.id) ?? 0) || !matchesSent(out, this.host.sent())) {
      this.stale = "queue order and read-back list disagree";
      return false;
    }
    if (this.order?.seq === out.seq && this.order.runtime.id === out.runtime.id && !sameOrder(this.order, out)) {
      this.stale = "the agent answered two orders at the same sequence";
      return false;
    }
    this.order = { runtime: out.runtime, seq: out.seq, order: out.order, ...(out.held !== undefined ? { held: out.held } : {}) };
    this.stale = undefined;
    return true;
  }

  private note(runtime: string, seq: number): void {
    this.top.set(runtime, Math.max(seq, this.top.get(runtime) ?? 0));
  }

  private currentGeneration(answer: number | undefined, dispatch: number): boolean {
    return (answer ?? dispatch) === this.generation;
  }

  private current(pin: ProcessPin, generation: number): boolean {
    return !this.closed && sameProcess(this.process, pin) && this.generation === generation;
  }

  private answeredHere(answer: CallAnswer, pin: ProcessPin, generation: number): boolean {
    this.presence();
    return this.current(pin, generation) && sameProcess(answer.process, pin) && this.currentGeneration(answer.generation, generation);
  }

  async send(id: string, target: QueueMoveTarget): Promise<QueueMoveOutput> {
    this.presence();
    if (this.move) throw this.host.notServed("a queue move is already pending");
    const { process: pin, generation } = this;
    if (this.closed || !pin || this.state().edit !== "ready") throw this.host.notServed("the agent's queue cannot be reordered now");
    const input: QueueMoveInput = "before" in target ? { id, before: target.before, key: freshKey() } : { id, to: target.to, key: freshKey() };
    let end!: Move["end"];
    const ended = new Promise<never>((_, reject) => { end = reject; });
    const attempt = { input, pin, generation, end };
    this.move = attempt;
    this.attempt = { id, status: "pending" };
    try {
      const sent = this.host.call(AGENT_CMD_QUEUE_MOVE, input, pin);
      this.host.changed();
      const answer = await Promise.race([sent, ended]);
      if (!this.answeredHere(answer, pin, generation) || this.move !== attempt) {
        throw new Error("the move reply came from another process or credential");
      }
      const out = answer.data as QueueMoveOutput;
      const defect = queueMoveDefect(out, input);
      if (defect || out.runtime.id !== pin.runtimeId) throw new Error(defect ?? "the move receipt named another runtime");
      this.move = undefined;
      this.attempt = { id, status: "done" };
      const effective = out.seq > (this.order?.seq ?? -1);
      this.note(out.runtime.id, out.seq);
      if (!this.accept(out) || effective) this.reconcile("the move's order is awaiting read-back");
      this.host.changed();
      return out;
    } catch (error) {
      this.presence();
      if (this.move === attempt) {
        const refusal = this.failMove(attempt, error);
        if (refusal) throw refusal;
      }
      throw error;
    }
  }

  private failMove(move: Move, error: unknown): CallRefused | undefined {
    const { input, pin, generation } = move;
    this.move = undefined;
    const refused = error instanceof CallRefused && error.outcome === "not-executed"
      && this.current(pin, generation) && this.currentGeneration(error.generation, generation)
      && (!error.process || sameProcess(error.process, pin));
    let reported: CallRefused | undefined;
    if (refused) {
      if (error.code === "permission-denied") this.denied = true;
      if (error.code === "unimplemented") this.notNow = true;
      const stateDetail = error.code === "conflict" && error.details?.find((detail) => detail.kind === AGENT_COMMAND_STATE_DETAIL);
      const state = stateDetail ? commandState(stateDetail, input) : undefined;
      const limitDetail = error.code === "resource-exhausted" && error.details?.find((detail) => detail.kind === AGENT_QUEUE_LIMIT_DETAIL && Object.keys(detail).length === 2);
      const limit = limitDetail ? limitDetail.limit : undefined;
      if (limit === "sequence") this.limitRuntime = pin.runtimeId;
      const details = [
        ...(state ? [{ kind: AGENT_COMMAND_STATE_DETAIL, ...state }] : []),
        ...(limit === "keys" || limit === "sequence" ? [{ kind: AGENT_QUEUE_LIMIT_DETAIL, limit }] : []),
        ...(error.details ?? []).filter((detail) => detail.kind !== AGENT_COMMAND_STATE_DETAIL && detail.kind !== AGENT_QUEUE_LIMIT_DETAIL),
      ];
      reported = new CallRefused(error.message, error.code, error.outcome, error.process, details.length ? details : undefined, error.generation);
      this.attempt = { id: input.id, status: "refused", code: error.code, ...(state ? { commandState: state } : {}),
        ...(limit === "keys" || limit === "sequence" ? { limit } : {}) };
    } else {
      this.attempt = { id: input.id, status: "unknown", ...(error instanceof CallRefused ? { code: error.code } : {}) };
    }
    this.reconcile(refused ? reason(error) : "the move may or may not have happened");
    return reported;
  }

  private abortMove(why: string): void {
    if (!this.move) return;
    const move = this.move;
    this.move = undefined;
    this.attempt = { id: move.input.id, status: "unknown" };
    move.end(new Error(why));
  }

  private reconcile(why: string): void {
    this.invalidate(why);
    this.host.changed();
    void this.refresh();
  }
}
