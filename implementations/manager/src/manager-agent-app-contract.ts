/** `agent-app-manage` and `agent-app-account` (SPEC 13.22): the computer's owner installs, updates or removes an agent app on it, signs it in
 *  or out, or gives it an API key. The caller names an app and an action, and for a change of the app the state it saw. An `operationId` is the time it was made,
 *  in milliseconds, and 32 hex digits of chance. */
const operationId = () => ({ type: "string", pattern: "^[0-9]{13}-[a-f0-9]{32}$" }) as const;
const appName = () => ({ type: "string", pattern: "^[a-z0-9][a-z0-9_-]{0,63}$" }) as const;
const confirmation = () => ({ type: "string", pattern: "^[A-Za-z0-9_-]{22}$" }) as const;
const coordinate = () => ({ type: "string", pattern: "^[A-Za-z0-9_-]{43}$" }) as const;
const version = () => ({ type: "string", maxLength: 80, pattern: "^[0-9][0-9A-Za-z.+-]{0,79}$" }) as const;
const closed = <P extends Record<string, unknown>>(required: P, optional: Record<string, unknown> = {}) =>
  ({ type: "object", additionalProperties: false, required: Object.keys(required), properties: { ...required, ...optional } }) as const;
const missing = () => closed({ state: { const: "missing" } });

export const AGENT_APP_MANAGE_INPUT_SCHEMA = {
  oneOf: [
    closed({
      op: { const: "start" }, action: { enum: ["install", "update", "remove"] }, name: appName(),
      operationId: operationId(), precondition: { oneOf: [missing(), closed({ state: { const: "installed" }, version: version() })] },
    }),
    closed({ op: { const: "confirm" }, operationId: operationId(), confirmation: confirmation() }),
    closed({ op: { const: "read" }, operationId: operationId() }),
  ],
} as const;

export const AGENT_APP_MANAGE_OUTPUT_SCHEMA = {
  oneOf: [
    closed({ operationId: operationId(), phase: { const: "pending" } }),
    closed({ operationId: operationId(), phase: { const: "needs-user" }, reason: { const: "confirmation-required" }, confirmation: confirmation() }),
    closed({ operationId: operationId(), phase: { const: "succeeded" }, app: { oneOf: [missing(), closed({ state: { const: "installed" } }, { version: version() })] } }),
    closed({ operationId: operationId(), phase: { const: "refused" }, reason: { enum: [
      "not-available", "switched-off", "not-authorized", "stale-id", "conflict", "precondition-changed", "busy", "in-use", "agents-unconfirmed",
      "not-installed-by-cotal", "requirements-missing", "state-unreadable", "confirmation-invalid", "confirmation-expired", "interrupted",
    ] } }),
    closed({ operationId: operationId(), phase: { const: "unknown" }, reason: { enum: ["unconfirmed", "change-failed"] } }),
  ],
} as const;

export const AGENT_APP_ACCOUNT_INPUT_SCHEMA = {
  oneOf: [
    closed({ op: { const: "start" }, action: { enum: ["sign-in", "sign-out", "set-key"] }, name: appName(), operationId: operationId() }),
    closed({ op: { const: "confirm" }, operationId: operationId(), confirmation: confirmation() }),
    closed({ op: { const: "seal" }, operationId: operationId(), sealed: { type: "string", maxLength: 1800, pattern: "^[A-Za-z0-9_-]{1,1024}\\.\\.[A-Za-z0-9_-]{16}\\.[A-Za-z0-9_-]{1,700}\\.[A-Za-z0-9_-]{22}$" } }),
    closed({ op: { const: "cancel" }, operationId: operationId() }),
    closed({ op: { const: "read" }, operationId: operationId() }),
  ],
} as const;

/** `approval` is for the person who asked, and stands in no event, log or record. `seal.key` is the public key with which their own client seals
 *  an API key. `expiresAt` is in epoch milliseconds. */
export const AGENT_APP_ACCOUNT_OUTPUT_SCHEMA = {
  oneOf: [
    closed({ operationId: operationId(), phase: { const: "pending" } }),
    closed({ operationId: operationId(), phase: { const: "needs-user" }, reason: { const: "approval-required" }, approval: closed({
      url: { type: "string", maxLength: 300, pattern: "^https://[a-z0-9.-]{1,253}/[A-Za-z0-9._~/-]*$" },
      userCode: { type: "string", pattern: "^[A-Z0-9][A-Z0-9-]{1,34}$" }, expiresAt: { type: "integer", minimum: 1 },
    }) }),
    closed({ operationId: operationId(), phase: { const: "needs-user" }, reason: { const: "key-required" }, seal: closed({
      key: closed({ kty: { const: "EC" }, crv: { const: "P-256" }, x: coordinate(), y: coordinate() }), expiresAt: { type: "integer", minimum: 1 },
    }) }),
    closed({ operationId: operationId(), phase: { const: "needs-user" }, reason: { const: "confirmation-required" }, confirmation: confirmation(), agents: { type: "integer", minimum: 0 } },
      { use: { enum: ["account", "key"] } }),
    closed({ operationId: operationId(), phase: { const: "succeeded" }, result: { enum: ["signed-in", "key-set", "signed-out"] } }),
    closed({ operationId: operationId(), phase: { const: "incomplete" }, reasons: { type: "array", minItems: 1, maxItems: 4, uniqueItems: true, items: { enum: [
      "agent-end-unconfirmed", "environment-sign-in", "agent-profile-copy", "state-unreadable",
    ] } } }),
    closed({ operationId: operationId(), phase: { const: "refused" }, reason: { enum: [
      "not-available", "unsupported", "switched-off", "not-authorized", "stale-id", "conflict", "busy", "not-installed", "already-signed-in", "already-has-key",
      "already-signed-out", "app-update-needed", "manager-update-needed", "device-approval-disabled", "approval-invalid", "approval-expired", "sign-in-failed",
      "key-not-received", "key-invalid", "cancelled", "other-owner", "agents-unconfirmed", "agents-changed", "sign-in-changed", "state-unreadable", "confirmation-invalid", "confirmation-expired", "interrupted",
    ] } }),
    closed({ operationId: operationId(), phase: { const: "unknown" }, reason: { enum: ["unconfirmed", "change-failed"] } }),
  ],
} as const;
