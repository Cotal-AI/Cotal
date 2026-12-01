/**
 * Why a native conversation's identity is being retired, as the client states it on the retirement
 * request. The value is the client's own statement: it is not a permission and proves nothing. An
 * authority must never grant more because of it. Its only use is that an explicit `disconnect` or
 * `logout` may end what an `exit` would leave running.
 */

/** The request header that carries the reason on `DELETE <conversation-identity-url>/<actor>`. */
export const CONVERSATION_RETIRE_REASON_HEADER = "Cotal-Conversation-Retire-Reason";

/** The closed list. `exit`: the host process or its native session ended. `disconnect`: the person
 *  or the agent called `cotal_disconnect`. `logout`: `cotal logout`. `replaced`: a different name,
 *  selection or space replaced an unclaimed identity. `reap`: cleanup of a consumer that is gone.
 *  `startup-failed`: the connection did not start after its identity was issued. */
export const CONVERSATION_RETIRE_REASONS = ["exit", "disconnect", "logout", "replaced", "reap", "startup-failed"] as const;

export type ConversationRetireReason = (typeof CONVERSATION_RETIRE_REASONS)[number];

/** The reason a value names, or `undefined` for an absent or unknown one. Unknown is never refused. */
export function conversationRetireReason(value: unknown): ConversationRetireReason | undefined {
  return typeof value === "string" && (CONVERSATION_RETIRE_REASONS as readonly string[]).includes(value)
    ? value as ConversationRetireReason : undefined;
}

/** A retry states the reason its first attempt saved. Only a record with none saved takes the new one. */
export function nextConversationRetireReason(
  saved: ConversationRetireReason | undefined, requested: ConversationRetireReason | undefined,
): ConversationRetireReason | undefined {
  return saved ?? requested;
}
