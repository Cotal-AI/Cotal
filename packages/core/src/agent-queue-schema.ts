export const AGENT_CMD_QUEUE = "queue";
export const AGENT_CMD_QUEUE_MOVE = "queue-move";
export const AGENT_QUEUE_ORDER_MAX = 8;
export const AGENT_QUEUE_LIMIT_DETAIL = "ai.cotal.agent.queue-limit";

export interface QueueEntry { id: string; kind: "turn" | "command"; now?: true; launch?: true }
export interface QueueOutput { runtime: { id: string; startedAt: number }; seq: number; order: QueueEntry[]; held?: string }
export type QueueMoveTarget = { before: string } | { to: "front" | "back" };
export type QueueMoveInput = { id: string; key: string } & QueueMoveTarget;
export interface QueueMoveOutput extends QueueOutput { id: string }
export interface QueueLimitDetail { kind: typeof AGENT_QUEUE_LIMIT_DETAIL; limit: "keys" | "sequence" }

function freeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value as Record<string, unknown>)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

const closed = (required: string[], properties: Record<string, unknown>) =>
  ({ type: "object", additionalProperties: false, ...(required.length ? { required } : {}), properties });
const UINT = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const RUNTIME = closed(["id", "startedAt"], { id: { type: "string", pattern: "^[A-Za-z0-9_-]{1,64}$" }, startedAt: UINT });
const COMMAND_ID = { type: "string", pattern: "^[a-z2-7]{26}$" };
const QUEUE_KEY = { type: "string", pattern: "^[A-Za-z0-9_-]{16,64}$" };
const QUEUE_ENTRY = closed(["id", "kind"], {
  id: COMMAND_ID, kind: { enum: ["turn", "command"] }, now: { const: true }, launch: { const: true },
});
const ORDER_PROPERTIES = {
  runtime: RUNTIME, seq: UINT, held: COMMAND_ID,
  order: { type: "array", maxItems: AGENT_QUEUE_ORDER_MAX, items: QUEUE_ENTRY },
};

export const AGENT_QUEUE_INPUT_SCHEMA = freeze(closed([], {}));
export const AGENT_QUEUE_OUTPUT_SCHEMA = freeze(closed(["runtime", "seq", "order"], ORDER_PROPERTIES));
export const AGENT_QUEUE_MOVE_INPUT_SCHEMA = freeze({ oneOf: [
  closed(["id", "before", "key"], { id: COMMAND_ID, before: COMMAND_ID, key: QUEUE_KEY }),
  closed(["id", "to", "key"], { id: COMMAND_ID, to: { enum: ["front", "back"] }, key: QUEUE_KEY }),
] });
export const AGENT_QUEUE_MOVE_OUTPUT_SCHEMA = freeze(closed(["id", "runtime", "seq", "order"], { id: COMMAND_ID, ...ORDER_PROPERTIES }));

/** Checks the take order invariants after schema validation. */
export function queueOrderDefect({ order, held }: QueueOutput): string | undefined {
  const ids = new Set(held === undefined ? [] : [held]);
  if (order.length + ids.size > AGENT_QUEUE_ORDER_MAX) return "queue exceeds its limit";
  let ordinary = false;
  for (const entry of order) {
    if (ids.has(entry.id)) return "queue repeats an item";
    ids.add(entry.id);
    if (entry.now && (ordinary || entry.kind !== "turn")) return "invalid priority item";
    if (entry.launch && (ordinary || entry.now || held !== undefined || entry.kind !== "command")) {
      return "invalid launch item";
    }
    ordinary ||= !entry.now;
  }
  return undefined;
}

/** Checks that a schema-validated receipt describes the requested move. */
export function queueMoveDefect(out: QueueMoveOutput, input: QueueMoveInput): string | undefined {
  const defect = queueOrderDefect(out);
  if (defect) return defect;
  if (out.id !== input.id) return "receipt names another item";
  const index = out.order.findIndex((entry) => entry.id === input.id);
  const item = out.order[index];
  if (item?.kind !== "turn") return "receipt does not list the moved turn";
  const next = out.order[index + 1];
  if ("before" in input) {
    if (next?.id !== input.before || next.kind !== "turn" || next.now !== item.now) return "turn is not before its anchor";
  } else if (input.to === "front") {
    const previous = out.order[index - 1];
    if (previous && previous.now === item.now && !previous.launch) return "turn is not at its first legal slot";
  } else if (next && next.now === item.now) {
    return "turn is not at the back of its part";
  }
  return undefined;
}
