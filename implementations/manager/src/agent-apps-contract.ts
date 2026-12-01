/**
 * The `agent-apps` command's wire schemas (Manager cluster revision 59). The caller names an
 * operation and, where it acts on one, an application by name. It never names a command, an
 * address, a path, an owner or an instance: the caller and the exact instance come from the
 * broker-authenticated subject and the Manager's own parent, never from these arguments.
 *
 * Every object is closed. Progress and refusal text is the computer's own fixed wording, never a
 * child process's output. The one value a caller supplies beyond a name is `answer.code`, the
 * maker's one-time sign-in code, which goes to that one live operation and is never echoed back.
 *
 * The vocabulary is wider than what works today. In this release the computer answers `list` only.
 * Every named action and every follow-up is reserved wire vocabulary that the computer refuses
 * before anything runs, so a later release can enable one without a new revision.
 */

const APP_NAME = { type: "string", pattern: "^[a-z0-9][a-z0-9_-]{0,63}$" } as const;
const OPERATION_ID = { type: "string", pattern: "^[A-Za-z0-9_-]{1,64}$" } as const;
const ACTIONS = ["install", "update", "remove", "sign-in", "sign-out", "switch"] as const;
const REASON_CODES = ["not-found", "unsupported", "local-sign-in-required", "prerequisite-missing", "busy", "conflict", "failed", "cancelled", "expired", "unknown"] as const;
const STAGES = ["started", "checking", "downloading", "applying", "approval-needed", "waiting-for-approval", "verifying", "finished"] as const;
const STATES = ["running", "succeeded", "refused", "failed", "cancelled", "expired", "unknown"] as const;
const SHORT_TEXT = { type: "string", minLength: 1, maxLength: 200 } as const;

const closed = (required: readonly string[], properties: Record<string, unknown>) =>
  ({ type: "object", additionalProperties: false, required: [...required], properties }) as const;

/** One request: list, a named operation on one app, or a follow-up on an operation this caller started. */
export const AGENT_APPS_INPUT_SCHEMA = {
  oneOf: [
    closed(["op"], { op: { const: "list" } }),
    closed(["op", "app"], { op: { enum: [...ACTIONS] }, app: APP_NAME }),
    closed(["op", "operationId"], { op: { const: "operation" }, operationId: OPERATION_ID, after: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER } }),
    closed(["op", "operationId"], { op: { const: "cancel" }, operationId: OPERATION_ID }),
    // Printable ASCII with no space; the computer applies the maker's own format before use.
    closed(["op", "operationId", "code"], { op: { const: "answer" }, operationId: OPERATION_ID, code: { type: "string", pattern: "^[!-~]{1,512}$" } }),
  ],
} as const;

const UPDATE_SCHEMA = {
  oneOf: [
    closed(["state", "version"], { state: { const: "available" }, version: SHORT_TEXT }),
    closed(["state"], { state: { const: "current" } }),
    closed(["state"], { state: { const: "unknown" } }),
  ],
} as const;

const ROW_SCHEMA = closed(["name", "title", "state", "update", "actions"], {
  name: APP_NAME,
  title: SHORT_TEXT,
  maker: SHORT_TEXT,
  package: SHORT_TEXT,
  state: { enum: ["signed-in", "installed", "signed-out", "missing"] },
  version: SHORT_TEXT,
  missing: { type: "array", maxItems: 16, items: SHORT_TEXT },
  install: closed(["source"], { source: { type: "string", minLength: 1, maxLength: 2048 }, needs: { type: "array", maxItems: 16, items: SHORT_TEXT } }),
  update: UPDATE_SCHEMA,
  auth: closed(["state"], {
    state: { enum: ["signed-in", "signed-out", "unknown"] },
    source: { enum: ["stored", "environment", "none"] },
    account: closed(["label"], { label: SHORT_TEXT, organization: SHORT_TEXT, plan: SHORT_TEXT }),
  }),
  actions: { type: "array", maxItems: ACTIONS.length, uniqueItems: true, items: { enum: [...ACTIONS] } },
  nextAction: { enum: ["install", "update", "sign-in"] },
});

const REASON_SCHEMA = closed(["code"], { code: { enum: [...REASON_CODES] }, message: { type: "string", minLength: 1, maxLength: 500 } });

const APPROVAL_SCHEMA = closed(["kind", "url", "expiresAt"], {
  kind: { enum: ["browser", "browser-code"] },
  url: { type: "string", pattern: "^https://", maxLength: 2048 },
  userCode: { type: "string", pattern: "^[!-~]{1,64}$" },
  expiresAt: { type: "integer", minimum: 0 },
});

const PROGRESS_SCHEMA = closed(["seq", "stage"], {
  seq: { type: "integer", minimum: 0 },
  stage: { enum: [...STAGES] },
  message: { type: "string", minLength: 1, maxLength: 500 },
  approval: APPROVAL_SCHEMA,
});

/** One reply: the app list, an operation's state, or a refusal with a fixed code. */
export const AGENT_APPS_OUTPUT_SCHEMA = {
  oneOf: [
    closed(["kind", "apps"], { kind: { const: "list" }, apps: { type: "array", maxItems: 64, items: ROW_SCHEMA } }),
    closed(["kind", "operationId", "app", "state", "events"], {
      kind: { const: "operation" },
      operationId: OPERATION_ID,
      app: ROW_SCHEMA,
      state: { enum: [...STATES] },
      events: { type: "array", maxItems: 64, items: PROGRESS_SCHEMA },
      lostBefore: { type: "integer", minimum: 0 },
      reason: REASON_SCHEMA,
    }),
    closed(["kind", "reason"], { kind: { const: "refusal" }, reason: REASON_SCHEMA, app: ROW_SCHEMA }),
  ],
} as const;

export type AgentAppsRequest =
  | { readonly op: "list" }
  | { readonly op: (typeof ACTIONS)[number]; readonly app: string }
  | { readonly op: "operation"; readonly operationId: string; readonly after?: number }
  | { readonly op: "cancel"; readonly operationId: string }
  | { readonly op: "answer"; readonly operationId: string; readonly code: string };
