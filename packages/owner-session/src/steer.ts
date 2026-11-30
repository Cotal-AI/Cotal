/**
 * What the session needs to steer a running turn (SPEC 13.22 `steer`, agent cluster revision 9): a
 * key for one steer, and the steer's own state read from a refusal's one detail.
 *
 * A key binds to a steer when the agent hands the words over and then keeps its first answer, so the
 * same key, text and run sent again hands nothing over and answers what the first did. That is how a
 * caller learns what became of a steer whose answer it lost; a new key would be a new steer.
 */
import type { CommandState } from "@cotal-ai/core/agent-contract";

/** The detail kind that carries a steer's own state on a refusal. */
export const STEER_STATE_DETAIL = "ai.cotal.agent.steer-state";
/** The detail kind of a refusal whose key is bound to another steer. */
export const STEER_KEY_CONFLICT_DETAIL = "ai.cotal.agent.steer-key-conflict";

/** How long after a steer was first sent the session still asks the agent about it under its key.
 *  The agent holds a key for 60 s after the later of its request's deadline and the harness's answer
 *  (SPEC 13.22), and the harness answers within 10 s; a caller's deadline adds at most the host's
 *  20 s. Past this, the key may be gone and the same request would be a new steer. */
export const STEER_KEY_HELD_MS = 60_000;

/** The run a steer is for, as the transcript shows it. */
export interface SteerRun {
  readonly threadId: string;
  readonly runId: string;
}

const KEY_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/** A fresh steer key: 22 characters of `[A-Za-z0-9_-]` (132 bits) from the platform's random source,
 *  inside the 16 to 64 the agent takes. */
export function steerKey(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(22));
  let key = "";
  for (const b of bytes) key += KEY_ALPHABET[b & 63];
  return key;
}

/** A steer's state from a `steer-state` detail, as the read-back list would show it: `handed-over`
 *  is `taken`, `delivered` is `started`. Undefined for a detail that is not one. */
export function steerState(detail: { readonly kind: string; readonly [key: string]: unknown } | undefined): { id: string; state: CommandState } | undefined {
  if (detail?.kind !== STEER_STATE_DETAIL || typeof detail.id !== "string" || detail.id.length === 0) return undefined;
  const code = detail.code;
  switch (detail.state) {
    case "handed-over": return { id: detail.id, state: { kind: "taken" } };
    case "delivered": return { id: detail.id, state: { kind: "started" } };
    case "refused":
      return code === "not-found" || code === "failed-precondition" || code === "unavailable"
        ? { id: detail.id, state: { kind: "refused", code, message: "the agent's harness refused the words" } }
        : undefined;
    case "unknown": return { id: detail.id, state: { kind: "unknown", code: "internal", message: "the words may have reached the turn" } };
    default: return undefined;
  }
}
