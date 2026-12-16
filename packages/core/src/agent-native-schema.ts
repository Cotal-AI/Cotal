/**
 * Revision 11 of the `agent` endpoint (SPEC 13.22): the closed native read model and action surface
 * behind `native-controls`, `native-action` and `native-action-state`. Node-free like the rest of the
 * agent contract: a browser loads it through `@cotal-ai/core/agent-contract`.
 *
 * Every kind, action, scope and state is a closed enum here. Nothing names a harness, and nothing
 * carries a native request, a path, a URL outside a sign-in state, or a generated native schema.
 */

/** The kinds a seat may serve, in the fixed order a `catalog` reply lists them. */
export const AGENT_NATIVE_KINDS = Object.freeze([
  "mcp", "extensions", "sessions", "history", "checkpoints", "tasks", "accounts", "limits", "rules", "hooks", "settings",
] as const);
export type NativeKind = (typeof AGENT_NATIVE_KINDS)[number];
/** The discovery kind: which of {@link AGENT_NATIVE_KINDS} the seat serves. */
export const AGENT_NATIVE_CATALOG = "catalog";

/** Each action and the one kind whose rows offer it. */
export const AGENT_NATIVE_ACTION_KINDS = Object.freeze({
  "mcp-enable": "mcp", "mcp-disable": "mcp", "mcp-reconnect": "mcp", "mcp-remove": "mcp", "mcp-sign-in": "mcp", "mcp-add": "mcp",
  "extension-install": "extensions", "extension-remove": "extensions", "extension-enable": "extensions", "extension-disable": "extensions", "extension-reload": "extensions",
  "session-rename": "sessions", "session-archive": "sessions", "session-unarchive": "sessions", "session-resume": "sessions",
  "checkpoint-preview": "checkpoints", "checkpoint-restore": "checkpoints",
  "task-stop": "tasks",
  "account-sign-in": "accounts", "account-sign-out": "accounts",
  "rule-remove": "rules", "rule-set-effect": "rules",
  "hook-enable": "hooks", "hook-disable": "hooks",
  "setting-set": "settings",
} as const satisfies Record<string, NativeKind>);
export type NativeActionName = keyof typeof AGENT_NATIVE_ACTION_KINDS;
export const AGENT_NATIVE_ACTIONS = Object.freeze(Object.keys(AGENT_NATIVE_ACTION_KINDS) as NativeActionName[]);
/** The action revision 14 adds. A caller pinned to a revision 13 digest is never offered it and cannot name it. */
export const AGENT_NATIVE_RESUME_ACTION: NativeActionName = "session-resume";
/** The two actions that may answer `authorizing`, and the one that answers `preview`. */
export const AGENT_NATIVE_SIGN_IN_ACTIONS: readonly NativeActionName[] = Object.freeze(["mcp-sign-in", "account-sign-in"]);
export const AGENT_NATIVE_PREVIEW_ACTION: NativeActionName = "checkpoint-preview";

/** A page carries at most this many rows; `limit` defaults to {@link AGENT_NATIVE_LIMIT_DEFAULT}. */
export const AGENT_NATIVE_LIMIT_MAX = 32;
export const AGENT_NATIVE_LIMIT_DEFAULT = 20;
/** A row offers at most this many actions. */
export const AGENT_NATIVE_OFFERS_MAX = 16;
/** One row's JSON is at most this many UTF-8 bytes. */
export const AGENT_NATIVE_ROW_MAX_BYTES = 24 * 1024;
/** A whole `native-controls` reply, envelope included, is at most this many UTF-8 bytes. */
export const AGENT_NATIVE_REPLY_MAX_BYTES = 192 * 1024;
/** A history row's text is at most this many code points; a longer one is cut and marked. */
export const AGENT_NATIVE_HISTORY_TEXT_MAX = 4096;
/** A cursor and a preview expire this long after they were issued. */
export const AGENT_NATIVE_CURSOR_TTL_MS = 120_000;
export const AGENT_NATIVE_PREVIEW_TTL_MS = 120_000;
/** A sign-in link expires at most this long after it was issued. */
export const AGENT_NATIVE_SIGN_IN_TTL_MS = 300_000;
/** A sign-in link is at most this many UTF-8 bytes. */
export const AGENT_NATIVE_URL_MAX_BYTES = 2048;
/** The one rule for a sign-in link, shared by the wire schema and the serving agent so they never
 *  disagree: lowercase `https://`, a host that starts with a letter, digit, `[` or `-`, then printable
 *  ASCII with no `"`, no `#` (so no fragment) and no `@` (so no user info). Printable ASCII makes the
 *  2048 code-unit bound the 2048-byte bound. One repetition, so the schema profile admits it. */
export const AGENT_NATIVE_SIGN_IN_URL_PATTERN = "^https://[A-Za-z0-9\\[-][!$-?A-~]*$";
/** How many action records one runtime holds, settled ones included. */
export const AGENT_NATIVE_RECORDS_MAX = 256;
/** Integer bounds: counts are at most 2^31 - 1, measured numbers at most 2^53 - 1. */
export const AGENT_NATIVE_COUNT_MAX = 2 ** 31 - 1;

export type NativeScope = "session" | "project" | "profile" | "managed";
const MCP_PERSISTENCE_ACTIONS = ["mcp-enable", "mcp-disable", "mcp-remove"] as const;
type McpPersistenceAction = (typeof MCP_PERSISTENCE_ACTIONS)[number];
const MCP_PERSISTENCE = ["session", "saved"] as const;
export type NativeActionOffer = (
  | { action: NativeActionName; persistence?: never }
  | { action: McpPersistenceAction; persistence: (typeof MCP_PERSISTENCE)[number] }
) & (
  | { availability: "enabled" }
  | { availability: "locked"; reason: string }
);

interface NativeRowBase {
  /** Opaque, connector-issued, 16 to 96 base64url characters. Never a path or a native id. */
  id: string;
  title: string;
  description?: string;
  scope: NativeScope;
  actions: NativeActionOffer[];
}
export type NativeMcpRow = NativeRowBase & (
  | { origin: "configured"; transport: NativeMcpTransport; connection: NativeMcpConnection; enabled?: boolean; tools?: number }
  | { origin: "catalog"; transport: NativeMcpTransport; connection: "unknown" });
export type NativeMcpTransport = "stdio" | "http" | "sse" | "sdk" | "other";
export type NativeMcpConnection = "connected" | "connecting" | "disconnected" | "failed" | "needs-auth" | "disabled" | "unknown";
export type NativeExtensionRow = NativeRowBase & { category: "plugin" | "skill" | "extension" | "output-style"; enabled?: boolean; version?: string; origin?: "installed" | "catalog" | "builtin" };
export type NativeSessionRow = NativeRowBase & { state: "saved" | "active" | "archived" | "unknown"; updatedAt?: string; current?: true; parentId?: string };
export type NativeHistoryRow = NativeRowBase & { role: "user" | "assistant" | "system"; text: string; at?: string; cut?: true; checkpointId?: string };
export type NativeCheckpointRow = NativeRowBase & { checkpointType: "conversation" | "files"; at?: string; sessionId: string; filesAffected?: number };
export type NativeTaskRow = NativeRowBase & { taskType: "agent" | "background" | "terminal" | "goal"; state: "running" | "completed" | "failed" | "stopped" | "unknown"; parentId?: string; startedAt?: string };
export type NativeAccountRow = NativeRowBase & { state: "signed-in" | "signed-out" | "managed" | "unknown"; provider?: string };
export type NativeLimitRow = NativeRowBase & { unit: "percent" | "requests" | "tokens"; used?: number; limit?: number; resetAt?: string };
export type NativeRuleRow = NativeRowBase & { effect: "allow" | "ask" | "deny"; subject: string; editable: boolean };
export type NativeHookRow = NativeRowBase & { event: string; enabled?: boolean; editable: boolean };
export type NativeSettingRow = NativeRowBase & { setting: string; editable: boolean } & (
  | { value: boolean; choices?: boolean[] }
  | { value: string; choices?: string[] });
export interface NativeRows {
  mcp: NativeMcpRow; extensions: NativeExtensionRow; sessions: NativeSessionRow; history: NativeHistoryRow;
  checkpoints: NativeCheckpointRow; tasks: NativeTaskRow; accounts: NativeAccountRow; limits: NativeLimitRow;
  rules: NativeRuleRow; hooks: NativeHookRow; settings: NativeSettingRow;
}
export type NativeRow = NativeRows[NativeKind];
export interface NativeCatalogItem {
  kind: NativeKind;
  /** At least one row of this kind may offer an enabled action that is not a read-only preview. */
  writable: boolean;
}

export type NativeControlsInput =
  | { runtimeId: string; kind: typeof AGENT_NATIVE_CATALOG }
  | { runtimeId: string; kind: "history"; resourceId: string; cursor?: string; limit?: number }
  | { runtimeId: string; kind: Exclude<NativeKind, "history">; cursor?: string; limit?: number };
export interface NativeRuntime { id: string; startedAt: number }
export type NativeControlsOutput =
  | { runtime: NativeRuntime; kind: typeof AGENT_NATIVE_CATALOG; revision: string; items: NativeCatalogItem[] }
  | { [K in NativeKind]: { runtime: NativeRuntime; kind: K; revision: string; items: NativeRows[K][]; nextCursor?: string } }[NativeKind];

export type NativeActionArgs = Record<string, never> | { name?: string } | { title: string } | { previewKey: string } | { effect: "allow" | "ask" | "deny" } | { value: boolean | string };
export interface NativeActionInput {
  runtimeId: string;
  revision: string;
  key: string;
  action: NativeActionName;
  resourceId: string;
  args: NativeActionArgs;
}
/** The SPEC refusal codes a `refused` state carries. */
export const AGENT_NATIVE_REFUSAL_CODES = Object.freeze([
  "bad-request", "not-found", "failed-precondition", "permission-denied", "unavailable", "unimplemented", "resource-exhausted",
] as const);
export type NativeRefusalCode = (typeof AGENT_NATIVE_REFUSAL_CODES)[number];
export type NativeActionState =
  | { status: "applying" }
  | { status: "applied" }
  | { status: "refused"; code: NativeRefusalCode; reason: string }
  | { status: "unknown" }
  | { status: "authorizing"; url: string; expiresAt: string }
  | { status: "preview"; restorable: boolean; filesAffected?: number; reason?: string; expiresAt: string };
export interface NativeActionOutput { runtime: NativeRuntime; key: string; state: NativeActionState }
export interface NativeActionStateInput { runtimeId: string; key: string }

// ---- the schemas ------------------------------------------------------------------------------

function freeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value as Record<string, unknown>)) freeze(child);
    Object.freeze(value);
  }
  return value;
}
const closed = (required: string[], properties: Record<string, unknown>) =>
  ({ type: "object", additionalProperties: false, ...(required.length ? { required } : {}), properties });
const b64url = (min: number, max: number) => ({ type: "string", pattern: `^[A-Za-z0-9_-]{${min},${max}}$` });
/** One line of text with no Unicode category C character and no line or paragraph separator. */
const line = (max: number) => ({ type: "string", pattern: `^[^\\p{C}\\u2028\\u2029]{1,${max}}$` });
/** A token: no white space and no category C character. */
const token = (max: number) => ({ type: "string", pattern: `^[^\\s\\p{C}]{1,${max}}$` });
const TIMESTAMP = { type: "string", pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\\.[0-9]{3}Z$" };
const COUNT = { type: "integer", minimum: 0, maximum: AGENT_NATIVE_COUNT_MAX };
const MEASURE = { type: "number", minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const RUNTIME_ID = { type: "string", pattern: "^[A-Za-z0-9_-]{1,64}$" };
const RUNTIME = closed(["id", "startedAt"], { id: RUNTIME_ID, startedAt: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER } });
const RESOURCE_ID = b64url(16, 96);
const REVISION = b64url(16, 64);
const KEY = b64url(16, 64);
const CURSOR = b64url(24, 96);
const LIMIT = { type: "integer", minimum: 1, maximum: AGENT_NATIVE_LIMIT_MAX };
const SCOPE = { enum: ["session", "project", "profile", "managed"] };
const BOOL = { type: "boolean" };
/** History text: up to 4096 code points, newlines kept, every other category C character refused. */
const HISTORY_TEXT = { type: "string", pattern: `^[^\\x00-\\x09\\x0b-\\x1f\\x7f-\\x9f\\p{Cf}\\p{Cs}\\p{Co}\\p{Cn}\\u2028\\u2029]{0,${AGENT_NATIVE_HISTORY_TEXT_MAX}}$` };

const actionsOf = (kind: NativeKind): NativeActionName[] => AGENT_NATIVE_ACTIONS.filter((a) => AGENT_NATIVE_ACTION_KINDS[a] === kind);
const canReportPersistence = (action: NativeActionName): action is McpPersistenceAction =>
  (MCP_PERSISTENCE_ACTIONS as readonly NativeActionName[]).includes(action);
const offers = (names: readonly NativeActionName[], persistence = false) => {
  const variants = (actions: readonly NativeActionName[], extra: Record<string, unknown> = {}) => {
    const action = { enum: [...actions] };
    return [
      closed(["action", "availability"], { action, availability: { const: "enabled" }, ...extra }),
      closed(["action", "availability", "reason"], { action, availability: { const: "locked" }, reason: line(240), ...extra }),
    ];
  };
  const annotated = persistence ? names.filter(canReportPersistence) : [];
  const other = persistence ? names.filter(action => !canReportPersistence(action)) : names;
  return {
    type: "array", maxItems: names.length === 0 ? 0 : AGENT_NATIVE_OFFERS_MAX,
    items: { oneOf: [
      ...variants(other),
      ...(annotated.length ? variants(annotated, { persistence: { enum: [...MCP_PERSISTENCE] } }) : []),
    ] },
  };
};
const row = (kind: NativeKind, required: string[], properties: Record<string, unknown>, offered: readonly NativeActionName[] = actionsOf(kind), persistence = false) =>
  closed(["id", "title", "scope", "actions", ...required], {
    id: RESOURCE_ID, title: line(120), description: line(240), scope: SCOPE, actions: offers(offered, persistence), ...properties,
  });
const MCP_TRANSPORT = { enum: ["stdio", "http", "sse", "sdk", "other"] };
const sessionsRow = (offered: readonly NativeActionName[]) =>
  row("sessions", ["state"], { state: { enum: ["saved", "active", "archived", "unknown"] }, updatedAt: TIMESTAMP, current: { const: true }, parentId: RESOURCE_ID }, offered);
const mcpRow = (persistence: boolean) => ({ oneOf: [
  row("mcp", ["origin", "transport", "connection"], {
    origin: { const: "configured" }, transport: MCP_TRANSPORT,
    connection: { enum: ["connected", "connecting", "disconnected", "failed", "needs-auth", "disabled", "unknown"] }, enabled: BOOL, tools: COUNT,
  }, actionsOf("mcp").filter((a) => a !== "mcp-add"), persistence),
  row("mcp", ["origin", "transport", "connection"], { origin: { const: "catalog" }, transport: MCP_TRANSPORT, connection: { const: "unknown" } }, ["mcp-add"]),
] });
const ROWS: Record<NativeKind, unknown> = {
  mcp: mcpRow(true),
  extensions: row("extensions", ["category"], {
    category: { enum: ["plugin", "skill", "extension", "output-style"] }, enabled: BOOL, version: line(80), origin: { enum: ["installed", "catalog", "builtin"] },
  }),
  sessions: sessionsRow(actionsOf("sessions")),
  history: row("history", ["role", "text"], { role: { enum: ["user", "assistant", "system"] }, text: HISTORY_TEXT, at: TIMESTAMP, cut: { const: true }, checkpointId: RESOURCE_ID }, []),
  checkpoints: row("checkpoints", ["checkpointType", "sessionId"], { checkpointType: { enum: ["conversation", "files"] }, at: TIMESTAMP, sessionId: RESOURCE_ID, filesAffected: COUNT }),
  tasks: row("tasks", ["taskType", "state"], {
    taskType: { enum: ["agent", "background", "terminal", "goal"] }, state: { enum: ["running", "completed", "failed", "stopped", "unknown"] }, parentId: RESOURCE_ID, startedAt: TIMESTAMP,
  }),
  accounts: row("accounts", ["state"], { state: { enum: ["signed-in", "signed-out", "managed", "unknown"] }, provider: line(80) }),
  limits: { oneOf: [
    row("limits", ["unit"], { unit: { const: "percent" }, used: { ...MEASURE, maximum: 100 }, limit: { ...MEASURE, maximum: 100 }, resetAt: TIMESTAMP }, []),
    row("limits", ["unit"], { unit: { enum: ["requests", "tokens"] }, used: MEASURE, limit: MEASURE, resetAt: TIMESTAMP }, []),
  ] },
  rules: row("rules", ["effect", "subject", "editable"], { effect: { enum: ["allow", "ask", "deny"] }, subject: line(160), editable: BOOL }),
  hooks: row("hooks", ["event", "editable"], { event: token(80), enabled: BOOL, editable: BOOL }),
  settings: { oneOf: [
    row("settings", ["setting", "value", "editable"], {
      setting: { type: "string", pattern: "^[a-z0-9-]{1,64}$" }, value: BOOL, editable: BOOL,
      choices: { type: "array", minItems: 1, maxItems: 2, items: BOOL },
    }),
    row("settings", ["setting", "value", "editable"], {
      setting: { type: "string", pattern: "^[a-z0-9-]{1,64}$" }, value: token(64), editable: BOOL,
      choices: { type: "array", minItems: 1, maxItems: 16, items: token(64) },
    }),
  ] },
};
/** The closed row schema of each kind, as data. */
export const AGENT_NATIVE_ROW_SCHEMAS: Readonly<Record<NativeKind, unknown>> = freeze(ROWS);

const NON_HISTORY = AGENT_NATIVE_KINDS.filter((k) => k !== "history");
export const AGENT_NATIVE_CONTROLS_INPUT_SCHEMA = freeze({ oneOf: [
  closed(["runtimeId", "kind"], { runtimeId: RUNTIME_ID, kind: { const: AGENT_NATIVE_CATALOG } }),
  closed(["runtimeId", "kind", "resourceId"], { runtimeId: RUNTIME_ID, kind: { const: "history" }, resourceId: RESOURCE_ID, cursor: CURSOR, limit: LIMIT }),
  closed(["runtimeId", "kind"], { runtimeId: RUNTIME_ID, kind: { enum: NON_HISTORY }, cursor: CURSOR, limit: LIMIT }),
] });
const nativeControlsOutput = (mcp: unknown, sessions: unknown) => freeze({ oneOf: [
  closed(["runtime", "kind", "revision", "items"], {
    runtime: RUNTIME, kind: { const: AGENT_NATIVE_CATALOG }, revision: REVISION,
    items: { type: "array", maxItems: AGENT_NATIVE_KINDS.length, items: closed(["kind", "writable"], { kind: { enum: [...AGENT_NATIVE_KINDS] }, writable: BOOL }) },
  }),
  ...AGENT_NATIVE_KINDS.map((kind) => closed(["runtime", "kind", "revision", "items"], {
    runtime: RUNTIME, kind: { const: kind }, revision: REVISION,
    items: { type: "array", maxItems: AGENT_NATIVE_LIMIT_MAX, items: kind === "mcp" ? mcp : kind === "sessions" ? sessions : ROWS[kind] }, nextCursor: CURSOR,
  })),
] });
/** The actions through agent cluster revision 13, in their wire order. */
const LEGACY_ACTIONS = AGENT_NATIVE_ACTIONS.filter((a) => a !== AGENT_NATIVE_RESUME_ACTION);
export const AGENT_NATIVE_CONTROLS_OUTPUT_SCHEMA = nativeControlsOutput(ROWS.mcp, ROWS.sessions);
/** The output pinned by clients through agent cluster revision 13: closed MCP offers and no
 *  `session-resume` offer. */
export const AGENT_NATIVE_CONTROLS_LEGACY_OUTPUT_SCHEMA = nativeControlsOutput(mcpRow(false), sessionsRow(actionsOf("sessions").filter((a) => a !== AGENT_NATIVE_RESUME_ACTION)));

const EMPTY_ARGS = closed([], {});
const ARGS: Partial<Record<NativeActionName, unknown>> = {
  "mcp-add": closed([], { name: { type: "string", pattern: "^[A-Za-z0-9_-]{1,64}$" } }),
  "session-rename": closed(["title"], { title: line(120) }),
  "checkpoint-restore": closed(["previewKey"], { previewKey: KEY }),
  "rule-set-effect": closed(["effect"], { effect: { enum: ["allow", "ask", "deny"] } }),
  "setting-set": closed(["value"], { value: { anyOf: [BOOL, token(64)] } }),
};
const nativeActionInput = (actions: readonly NativeActionName[]) => freeze({ oneOf: actions.map((action) =>
  closed(["runtimeId", "revision", "key", "action", "resourceId", "args"], {
    runtimeId: RUNTIME_ID, revision: REVISION, key: KEY, action: { const: action }, resourceId: RESOURCE_ID, args: ARGS[action] ?? EMPTY_ARGS,
  })) });
export const AGENT_NATIVE_ACTION_INPUT_SCHEMA = nativeActionInput(AGENT_NATIVE_ACTIONS);
/** The input pinned by clients through agent cluster revision 13: every action but `session-resume`. */
export const AGENT_NATIVE_ACTION_LEGACY_INPUT_SCHEMA = nativeActionInput(LEGACY_ACTIONS);
const STATE = { oneOf: [
  closed(["status"], { status: { const: "applying" } }),
  closed(["status"], { status: { const: "applied" } }),
  closed(["status", "code", "reason"], { status: { const: "refused" }, code: { enum: [...AGENT_NATIVE_REFUSAL_CODES] }, reason: line(240) }),
  closed(["status"], { status: { const: "unknown" } }),
  closed(["status", "url", "expiresAt"], { status: { const: "authorizing" }, url: { type: "string", maxLength: AGENT_NATIVE_URL_MAX_BYTES, pattern: AGENT_NATIVE_SIGN_IN_URL_PATTERN }, expiresAt: TIMESTAMP }),
  closed(["status", "restorable", "expiresAt"], { status: { const: "preview" }, restorable: BOOL, filesAffected: COUNT, reason: line(240), expiresAt: TIMESTAMP }),
] };
/** `native-action` and `native-action-state` answer the same shape, so they share one output digest. */
export const AGENT_NATIVE_ACTION_OUTPUT_SCHEMA = freeze(closed(["runtime", "key", "state"], { runtime: RUNTIME, key: KEY, state: STATE }));
export const AGENT_NATIVE_ACTION_STATE_INPUT_SCHEMA = freeze(closed(["runtimeId", "key"], { runtimeId: RUNTIME_ID, key: KEY }));
export const AGENT_NATIVE_ACTION_STATE_OUTPUT_SCHEMA = AGENT_NATIVE_ACTION_OUTPUT_SCHEMA;

// ---- the checks the schemas cannot make -------------------------------------------------------

/** Why one row of `kind` must not be served or used, or undefined: the rules the row schema cannot
 *  say. Each action is offered once and belongs to the row's kind; a catalog MCP row offers only
 *  `mcp-add` and a configured one never does; a setting offers `setting-set` only with `choices`, its
 *  choices are unique and hold its value; a limit's `used` is not above its `limit`. A reader runs it
 *  before it renders a row, and the agent before it replies. It never throws, whatever it is given,
 *  and its answer never quotes the row's own text or id. */
export function nativeRowDefect(kind: NativeKind, row: unknown): string | undefined {
  if (typeof row !== "object" || row === null || Array.isArray(row)) return "a row is not an object";
  const r = row as Record<string, unknown>;
  const at = "a row";
  if (!Array.isArray(r.actions)) return `${at}: actions is not a list`;
  const seen = new Set<string>();
  for (const o of r.actions as unknown[]) {
    const a = typeof o === "object" && o !== null ? (o as { action?: unknown }).action : undefined;
    if (typeof a !== "string" || !Object.hasOwn(AGENT_NATIVE_ACTION_KINDS, a)) return `${at}: offers an unknown action`;
    if (AGENT_NATIVE_ACTION_KINDS[a as NativeActionName] !== kind) return `${at}: offers ${a}, which is not a ${kind} action`;
    if (seen.has(a)) return `${at}: offers ${a} twice`;
    seen.add(a);
  }
  if (kind === "mcp" && r.origin === "catalog" && [...seen].some((a) => a !== "mcp-add")) return `${at}: a catalog server offers only mcp-add`;
  if (kind === "sessions" && seen.has(AGENT_NATIVE_RESUME_ACTION) && (r.current === true || r.state === "archived"))
    return `${at}: the current or an archived session never offers session-resume`;
  if (kind === "mcp" && r.origin === "configured" && seen.has("mcp-add")) return `${at}: a configured server never offers mcp-add`;
  if (kind === "settings") {
    const choices = r.choices;
    if (seen.has("setting-set") && choices === undefined) return `${at}: setting-set is offered without choices`;
    if (choices !== undefined) {
      if (!Array.isArray(choices)) return `${at}: choices is not a list`;
      if (new Set(choices).size !== choices.length) return `${at}: a choice repeats`;
      if (!choices.includes(r.value)) return `${at}: the value is not among the choices`;
    }
  }
  if (kind === "limits" && typeof r.used === "number" && typeof r.limit === "number" && r.used > r.limit) return `${at}: used is above limit`;
  return undefined;
}
