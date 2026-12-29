/**
 * A failed OpenCode turn, relayed as the presence condition (SPEC §6).
 *
 * Without it a failed turn left the seat at plain `idle`, which every observer reads as "finished
 * and fine": a seat whose provider rejected every turn with a 401 looked healthy. The condition
 * carries OpenCode's native kind as `source`, the HTTP status it reports, and core's sentence for the
 * code. OpenCode's own message stays in OpenCode's log and session.
 *
 * A native kind that names one category maps to its code. For any other kind the HTTP status decides, and without one
 * the failure is `failed`, so nothing here classifies an error OpenCode did not. Both lines name their errors natively:
 * - 1.x: the `session.error` payload is a tagged union keyed by `name` (`ProviderAuthError`,
 *   `APIError`, `MessageOutputLengthError`, `UnknownError`, ...), its text in `data.message`. A refused model call
 *   is an `APIError` whatever the reason, with the provider's answer in `data.statusCode`.
 * - 2.x: `session.execution.failed` carries `error: { type, message }`, with `type` from OpenCode's
 *   `provider.*` family (measured on 2.2.5: a provider 401 is `provider.auth`, "Missing API key").
 */
import { reportedCondition, statusCondition, type PresenceConditionCode } from "@cotal-ai/core";

/** Why a turn failed: its condition, whose sentence is also what a workflow turn reports. */
export type TurnFailure = ReturnType<typeof reportedCondition>;

const OPENCODE1_CONDITIONS: Record<string, PresenceConditionCode> = {
  ProviderAuthError: "auth",
  MessageOutputLengthError: "context",
};

const OPENCODE2_CONDITIONS: Record<string, PresenceConditionCode> = {
  "provider.auth": "auth",
  "provider.rate-limit": "rate_limit",
  "provider.budget-limit": "budget",
  "provider.model-budget-limit": "budget",
  "provider.invalid-request": "request",
  "provider.no-route": "model",
  "provider.unknown": "model",
  "provider.internal": "server",
};

function condition(map: Record<string, PresenceConditionCode>, source: unknown, status: unknown): TurnFailure {
  const kind = typeof source === "string" && source ? source : undefined;
  return reportedCondition((kind === undefined ? undefined : map[kind]) ?? statusCondition(status) ?? "failed", { source: kind, status });
}

/** OpenCode 1.x `session.error` payload → condition. Shape-tolerant: a payload with no name is
 *  still a failed turn, one that cannot say its kind. */
export function opencode1FailureCondition(error: unknown): TurnFailure {
  const e = (typeof error === "object" && error !== null ? error : {}) as { name?: unknown; data?: { statusCode?: unknown } };
  return condition(OPENCODE1_CONDITIONS, e.name, e.data?.statusCode);
}

/** OpenCode 2.x `session.execution.failed` data → condition. */
export function opencode2FailureCondition(data: Record<string, unknown> | undefined): TurnFailure {
  const e = (typeof data?.error === "object" && data.error !== null ? data.error : {}) as { type?: unknown; status?: unknown };
  return condition(OPENCODE2_CONDITIONS, e.type, e.status);
}
