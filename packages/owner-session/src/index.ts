/**
 * `@cotal-ai/owner-session`: one reader of an agent's session, pure and browser-safe. It decodes and
 * pairs the frames of a seat's event channel and payload rail, reads a tool call's view, applies the
 * prompt reader rules of SPEC 13.22, follows what the owner sent to a final state, and composes them
 * into one session over a transport the host implements. It depends on
 * `@cotal-ai/core/agent-contract` only.
 */
export { companionOf, decodeFrame, FrameLog, joinHistory, type AguiEventLike, type FrameGap, type FrameMessage, type FramePlane, type SeatId, type SessionFrame } from "./frames.js";
export { classifyOption, laterState, neutralise, plainOptions, promptOutcomeLabel, promptRefusal, PromptList, CLOSED_PROMPTS_MAX, OUTCOMES_KEPT_MAX, PROMPT_REPLACED_LABEL, PROMPT_UNREACHABLE_LABEL, UNREACHABLE_PROMPTS_MAX, type ClosedPrompt, type OptionClass, type PromptCursor, type UnreachablePrompt } from "./prompts.js";
export { isFinal, SentTracker, type SentDetailState, type SentItem, type SentKind, type SentState } from "./sent.js";
export { OptionList, type OptionChoice, type OptionsOutput, type SessionOption, type SetOptionOutput, type UnlistedWrite } from "./options.js";
export { STEER_KEY_CONFLICT_DETAIL, STEER_KEY_HELD_MS, STEER_KEYS_MAX, STEER_STATE_DETAIL, steerKey, steerState, type SteerRun } from "./steer.js";
export { SESSION_STEER_CALL_MS, SESSION_STEER_REPEAT_MS, sessionSteerLabel, type SessionSteerItem, type SessionSteerShown } from "./session-steer.js";
export { SENT_GONE_ROWS_MAX, SentList, type SentDetail, type SentRow } from "./sent-list.js";
export { NATIVE_ACTIONS_KEPT, NativeView, nativePageDefect, nativeStateFits, type NativeActionItem, type NativeActionRead, type NativeActionShown, type NativeCatalog, type NativePage, type NativePanel, type NativeState, type PageTicket } from "./native.js";
export { nativeActionKey, type NativeActionArgs } from "./native-session.js";
export type { QueueAttempt, QueueState } from "./queue-session.js";
export { NotServed, openSession, OwnerSession, servesOf, type AnswerExtra, type AnswerReceipt, type OpenPrompt, type Serves, type SessionState } from "./session.js";
export { CallRefused, type CallAnswer, type CallOutcome, type ProcessPin, type RailRead, type SeatPresence, type SessionTransport } from "./transport.js";
export { toolCallKey, toolViewFor, toolViewOf, toolViews } from "./tool-views.js";
