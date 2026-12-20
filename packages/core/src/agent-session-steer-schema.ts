/**
 * `session-steer` (SPEC 13.22, revision 18): the owner's words handed once to the agent's harness
 * session, where the harness cannot pin them to one turn. Node-free, as the rest of the contract.
 */
export const AGENT_CMD_SESSION_STEER = "session-steer";
/** A `session-steer` carries at most this many code points of text. */
export const AGENT_SESSION_STEER_TEXT_MAX = 16384;
/** The detail kind of a refusal whose key is bound to another request. */
export const AGENT_SESSION_STEER_KEY_CONFLICT_DETAIL = "ai.cotal.agent.session-steer-key-conflict";

/** What the agent proved about the words: the native signal it answered at. */
export type SessionSteerState = "queued" | "inserted" | "turn-started" | "handed-over";
/** `lookup: true` only reads the key's record: it never dispatches, and a key with no record is `not-found`. */
export interface SessionSteerInput { text: string; key: string; lookup?: true }
export interface SessionSteerOutput { id: string; state: SessionSteerState; changed?: true }
/** `heldId` names the send the key is bound to. */
export interface SessionSteerKeyConflictDetail { kind: typeof AGENT_SESSION_STEER_KEY_CONFLICT_DETAIL; heldId: string }

function freeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value as Record<string, unknown>)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

const closed = (required: string[], properties: Record<string, unknown>) =>
  ({ type: "object", additionalProperties: false, ...(required.length ? { required } : {}), properties });

// `text` is 1 to 16,384 code points with no lone surrogate: the agent checks the code points, since
// `maxLength` counts them and a pattern cannot refuse a lone surrogate in every engine.
export const AGENT_SESSION_STEER_INPUT_SCHEMA = freeze(closed(["text", "key"], {
  text: { type: "string", minLength: 1, maxLength: AGENT_SESSION_STEER_TEXT_MAX },
  key: { type: "string", pattern: "^[A-Za-z0-9_-]{16,64}$" },
  lookup: { const: true },
}));
export const AGENT_SESSION_STEER_OUTPUT_SCHEMA = freeze(closed(["id", "state"], {
  id: { type: "string", pattern: "^[a-z2-7]{26}$" },
  state: { enum: ["queued", "inserted", "turn-started", "handed-over"] },
  changed: { const: true },
}));
