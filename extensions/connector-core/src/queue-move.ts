import {
  AGENT_COMMAND_STATE_DETAIL, AGENT_QUEUE_LIMIT_DETAIL, EpEnvelopeError, queueMoveDefect, queueOrderDefect,
  type EpErrorCode, type EpPrincipalServeContext, type QueueEntry, type QueueLimitDetail,
  type QueueMoveInput, type QueueMoveOutput, type QueueOutput,
} from "@cotal-ai/core";
import type { Entry, LaneObserver } from "./agent-commands.js";
import { sentRuntimeOf } from "./sent-store.js";
import { KeyTable } from "./turn-now-keys.js";

type QueueObserver = Required<Pick<LaneObserver, "cursor" | "canReorder" | "reordered" | "reorderPublish">>;
const refuse = (code: EpErrorCode, message: string, details?: ConstructorParameters<typeof EpEnvelopeError>[2]): never => {
  throw new EpEnvelopeError(code, message, details, "not-executed");
};
const limit = (limit: QueueLimitDetail["limit"], message: string): never =>
  refuse("resource-exhausted", message, [{ kind: AGENT_QUEUE_LIMIT_DETAIL, limit }]);

export function queueObserver(observer?: LaneObserver): QueueObserver | undefined {
  if (observer?.cursor && observer.canReorder && observer.reordered && observer.reorderPublish) return observer as QueueObserver;
  return undefined;
}

interface QueueLane {
  observer: QueueObserver | undefined;
  line: Entry[];
  priority: Entry[];
  launch: Entry | undefined;
  held: Entry | undefined;
  known(id: string): Entry;
  /** Why the lane refuses work, undefined while it is open. */
  closed(): string | undefined;
  takesTurns(): boolean;
  pending(id: string): boolean;
}

function requireObserver(lane: QueueLane): QueueObserver {
  return lane.observer ?? refuse("unimplemented", "this agent keeps no queue order on this mesh");
}

function snapshot(lane: QueueLane, ctx: EpPrincipalServeContext, seq: number): QueueOutput {
  const { held, launch, priority, line } = lane;
  const order: QueueEntry[] = priority.map((entry) => ({ id: entry.id, kind: "turn", now: true }));
  for (const entry of line) {
    if (entry === held || entry.unlisted) continue;
    order.push({ id: entry.id, kind: "turn" in entry.job ? "turn" : "command", ...(entry === launch ? { launch: true } : {}) });
  }
  return { runtime: sentRuntimeOf(ctx), seq, order, ...(held?.state.kind === "queued" && !held.unlisted ? { held: held.id } : {}) };
}

export function readQueue(ctx: EpPrincipalServeContext, lane: QueueLane): QueueOutput {
  const out = snapshot(lane, ctx, requireObserver(lane).cursor());
  const defect = queueOrderDefect(out);
  if (defect) refuse("internal", defect);
  return out;
}

function prepareMove(lane: QueueLane, input: QueueMoveInput) {
  const subject = lane.known(input.id);
  const anchor = "before" in input ? lane.known(input.before) : undefined;
  for (const entry of anchor ? [subject, anchor] : [subject]) {
    if (entry.state.kind !== "queued") {
      refuse("conflict", `item ${entry.id} is ${entry.state.kind}`, [{ kind: AGENT_COMMAND_STATE_DETAIL, id: entry.id, state: entry.state }]);
    }
  }
  if (!("turn" in subject.job) || (anchor && !("turn" in anchor.job))) {
    refuse("failed-precondition", "queue-move takes queued turns only");
  }
  const priority = lane.priority.includes(subject);
  const part = priority ? lane.priority : lane.line;
  if (anchor && !part.includes(anchor)) refuse("failed-precondition", "queue-move stays in one part of the queue");
  if (lane.pending(subject.id) || (anchor && lane.pending(anchor.id))) {
    refuse("unavailable", "a turn-now answer for this move is pending");
  }
  const next = part.filter((entry) => entry !== subject);
  const index = anchor ? next.indexOf(anchor) : "to" in input && input.to === "front"
    ? (!priority && next[0] && next[0] === lane.launch ? 1 : 0) : next.length;
  next.splice(index, 0, subject);
  return { next, priority, changed: part[index] !== subject };
}

export function moveQueue(ctx: EpPrincipalServeContext, lane: QueueLane, keys: KeyTable<QueueMoveOutput>): QueueMoveOutput {
  const observer = requireObserver(lane);
  const input = ctx.request.args as unknown as QueueMoveInput;
  if ("before" in input && input.before === input.id) refuse("bad-request", "a turn cannot move before itself");
  const caller = `${ctx.caller.owner}.${ctx.caller.actor}.${ctx.caller.uid}`;
  const { id: envelope } = ctx.request;
  const deadlineAt = ctx.receivedAtMonotonicMs + ctx.request.deadlineMs!;
  const fingerprint = "before" in input ? `move:${input.id}:before:${input.before}` : `move:${input.id}:to:${input.to}`;
  // A repeat of a bound move gets its first answer, also once the lane has closed.
  const replay = keys.repeat(envelope, input.key, fingerprint, deadlineAt, caller);
  if (replay) return replay;
  const closed = lane.closed();
  if (closed !== undefined) refuse("unavailable", closed);
  if (!lane.takesTurns()) refuse("unimplemented", "this agent's connector takes no turn from its owner now");
  if (keys.full(2)) limit("keys", "this agent holds too many queue moves now");

  const { next, priority, changed } = prepareMove(lane, input);
  if (changed && !observer.canReorder()) limit("sequence", "this agent's read-back store takes no more order changes");
  const part = priority ? "priority" : "line";
  const prospective = { ...lane, [part]: next };
  const receipt = { id: input.id, ...snapshot(prospective, ctx, observer.cursor() + (changed ? 1 : 0)) };
  const defect = queueMoveDefect(receipt, input);
  if (defect) refuse("internal", defect);

  lane[part] = next;
  if (changed) observer.reordered();
  keys.bind(envelope, input.key, fingerprint, input.id, receipt, deadlineAt, caller);
  if (changed) observer.reorderPublish();
  return receipt;
}
