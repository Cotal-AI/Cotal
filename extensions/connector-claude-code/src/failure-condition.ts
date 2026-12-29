import { reportedCondition, statusCondition, type PresenceConditionCode } from "@cotal-ai/core";

/** Claude Code's closed names for what ended a turn. */
const CLAUDE_FAILURE_CONDITIONS: Record<string, PresenceConditionCode> = {
  rate_limit: "rate_limit",
  overloaded: "overloaded",
  authentication_failed: "auth",
  oauth_org_not_allowed: "auth",
  cloud_credential_error: "auth",
  account_on_hold: "billing",
  billing_error: "billing",
  invalid_request: "request",
  model_not_found: "model",
  server_error: "server",
  max_output_tokens: "context",
};

/** The condition of a turn Claude Code says failed. `kind` is its own name for the failure, on the hook
 *  that reports the end or on the answer it writes in place of a refused call. For a name that is not
 *  in the list, such as `unknown`, the HTTP status decides, and without one it is a plain failure. */
export function claudeFailure(kind: unknown, status?: unknown): ReturnType<typeof reportedCondition> {
  const code = typeof kind === "string" && Object.hasOwn(CLAUDE_FAILURE_CONDITIONS, kind) ? CLAUDE_FAILURE_CONDITIONS[kind] : statusCondition(status);
  return reportedCondition(code ?? "failed", { source: kind, status });
}
