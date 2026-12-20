/**
 * Revision 17 of the `agent` endpoint (SPEC 13.22): `mcp-templates`, `mcp-change` and
 * `mcp-change-state`, which add, enable, disable and remove an MCP server of any transport on the
 * agent's own harness. Node-free like the rest of the agent contract.
 *
 * A definition travels in clear inside an owner request. Nothing here echoes it: no output schema has
 * a field that could hold a command, a URL, a header or an env value, and every refusal of
 * `mcp-change` carries one fixed detail ({@link AGENT_MCP_CHANGE_DETAIL}). The server's name is the
 * one definition field that becomes visible, as the title of its `native-controls` row.
 */
import type { NativeRuntime } from "./agent-native-schema.js";

export const AGENT_CMD_MCP_TEMPLATES = "mcp-templates";
export const AGENT_CMD_MCP_CHANGE = "mcp-change";
export const AGENT_CMD_MCP_CHANGE_STATE = "mcp-change-state";

/** The detail kind every `mcp-change` refusal carries, with one of {@link AGENT_MCP_CHANGE_REASONS}. */
export const AGENT_MCP_CHANGE_DETAIL = "ai.cotal.agent.mcp-change";
export const AGENT_MCP_CHANGE_REASONS = Object.freeze([
  "envelope", "schema", "definition", "internal", "transport", "consent", "locked", "field-unsupported",
  "exists", "stale-replace", "stale", "busy", "records", "not-found", "runtime", "stopping", "self", "full",
] as const);
export type McpChangeReason = (typeof AGENT_MCP_CHANGE_REASONS)[number];

/** A whole `mcp-change` request on the wire, envelope included, is at most this many bytes. */
export const AGENT_MCP_CHANGE_MAX_BYTES = 24 * 1024;
/** How many MCP change records one runtime holds, settled ones included. Separate from the
 *  `native-action` records, so neither can shut the other out. */
export const AGENT_MCP_RECORDS_MAX = 64;
/** A native call that has not returned after this long locks MCP changes on the runtime until it
 *  restarts. Other native actions keep working. */
export const AGENT_MCP_STUCK_MS = 60_000;

export const AGENT_MCP_NAME_PATTERN = "^[a-z0-9][a-z0-9_-]{0,63}$";
export const AGENT_MCP_ENV_NAME_PATTERN = "^[A-Za-z_][A-Za-z0-9_]{0,63}$";
/** RFC 9110 token, at most 64 characters. */
export const AGENT_MCP_HEADER_NAME_PATTERN = "^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,64}$";
export const AGENT_MCP_FORBIDDEN_HEADERS: readonly string[] = Object.freeze([
  "host", "content-length", "transfer-encoding", "connection", "upgrade", "mcp-session-id", "mcp-protocol-version", "cookie",
]);
export const AGENT_MCP_ARGS_MAX = 64;
export const AGENT_MCP_MAP_MAX = 32;
/** A field value is at most this many UTF-8 bytes; the schema bounds code units, the agent bytes. */
export const AGENT_MCP_VALUE_MAX_BYTES = 4096;

export type McpTransport = "stdio" | "http" | "sse";
export type McpPersistence = "session" | "saved";
export type McpChangeOp = "enable" | "disable" | "remove";
/** Whether the computer's user allows MCP servers from Cloud for this launch (`cotal host mcp allow`). */
export type McpConsent = "allowed" | "off";
export interface McpPersistenceOffer { value: McpPersistence; effect: "now" | "next-start" }
export type McpAvailability = "enabled" | { locked: string };
export interface McpTemplate {
  transport: McpTransport;
  persistence: McpPersistenceOffer[];
  /** `ref` lists the persistence values whose change may carry a reference; empty means none. */
  fields: { cwd: boolean; env: boolean; headers: boolean; ref: McpPersistence[] };
  availability: McpAvailability;
}
export interface McpChangeCell { op: McpChangeOp; persistence: McpPersistenceOffer[]; availability: McpAvailability }
export interface McpTemplatesInput { runtimeId: string }
export interface McpTemplatesOutput { runtime: NativeRuntime; revision: string; consent: McpConsent; templates: McpTemplate[]; changes: McpChangeCell[] }

export type McpSlot = { value: string } | { ref: string };
export type McpServerDefinition =
  | { transport: "stdio"; command: string; args?: string[]; cwd?: string; env?: Record<string, McpSlot> }
  | { transport: "http" | "sse"; url: string; headers?: Record<string, McpSlot> };
export interface McpDefinition { name: string; server: McpServerDefinition }
export type McpChangeInput = { runtimeId: string; key: string; templates: string } & (
  | { op: "create"; persistence: McpPersistence; definition: McpDefinition; replace?: { revision: string; resourceId: string } }
  | { op: McpChangeOp; persistence: McpPersistence; revision: string; resourceId: string });
export interface McpChangeStateInput { runtimeId: string; key: string }
/** `pending`: admitted, not yet with the harness. `unknown` with `final`: Cotal's own call ended
 *  without proof, and nothing Cotal does will settle it; the owner checks the server. */
export type McpChangeState =
  | { status: "pending" }
  | { status: "applying" }
  | { status: "applied" }
  | { status: "refused"; reason: McpChangeReason; executed: boolean }
  | { status: "unknown"; final: boolean };
/** `live: proved` means the harness registered the change. `connection` is the server's native state
 *  then, when the harness reports it: a registered server can still have failed or need sign-in. */
export interface McpEvidence {
  durable: "proved" | "absent" | "not-applicable" | "unknown";
  live: "proved" | "absent" | "next-start" | "unknown";
  connection?: "connected" | "connecting" | "needs-auth" | "failed" | "disabled";
}
export interface McpChangeOutput { runtime: NativeRuntime; key: string; state: McpChangeState; evidence?: McpEvidence }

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
const RUNTIME_ID = { type: "string", pattern: "^[A-Za-z0-9_-]{1,64}$" };
const RUNTIME = closed(["id", "startedAt"], { id: RUNTIME_ID, startedAt: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER } });
const REVISION = b64url(16, 64);
const KEY = b64url(16, 64);
const RESOURCE_ID = b64url(16, 96);
const BOOL = { type: "boolean" };
const LOCKED = { type: "string", pattern: "^[^\\p{C}\\u2028\\u2029]{1,240}$" };
const PERSISTENCE = { enum: ["session", "saved"] };
const OFFER = closed(["value", "effect"], { value: PERSISTENCE, effect: { enum: ["now", "next-start"] } });
const OFFERS = { type: "array", maxItems: 2, items: OFFER };
const AVAILABILITY = { oneOf: [{ const: "enabled" }, closed(["locked"], { locked: LOCKED })] };
/** One field value: no NUL, CR or LF. Its byte bound is checked by the agent. */
const VALUE = { type: "string", maxLength: AGENT_MCP_VALUE_MAX_BYTES, pattern: "^[^\\u0000\\r\\n]*$" };
const SLOT = { oneOf: [closed(["value"], { value: VALUE }), closed(["ref"], { ref: { type: "string", pattern: AGENT_MCP_ENV_NAME_PATTERN } })] };
const slots = (name: string) => ({ type: "object", maxProperties: AGENT_MCP_MAP_MAX, propertyNames: { pattern: name }, additionalProperties: SLOT });
const PATH = { type: "string", minLength: 1, maxLength: 1024, pattern: "^[^\\u0000\\r\\n]*$" };
const SERVER = { oneOf: [
  closed(["transport", "command"], {
    transport: { const: "stdio" }, command: PATH, args: { type: "array", maxItems: AGENT_MCP_ARGS_MAX, items: VALUE }, cwd: PATH,
    env: slots(AGENT_MCP_ENV_NAME_PATTERN),
  }),
  closed(["transport", "url"], {
    transport: { enum: ["http", "sse"] }, url: { type: "string", maxLength: 2048, pattern: "^https?://[^\\s#]+$" },
    headers: slots(AGENT_MCP_HEADER_NAME_PATTERN),
  }),
] };
const DEFINITION = closed(["name", "server"], { name: { type: "string", pattern: AGENT_MCP_NAME_PATTERN }, server: SERVER });
const ROW = closed(["revision", "resourceId"], { revision: REVISION, resourceId: RESOURCE_ID });
const HEAD = { runtimeId: RUNTIME_ID, key: KEY, templates: REVISION, persistence: PERSISTENCE };

export const AGENT_MCP_TEMPLATES_INPUT_SCHEMA = freeze(closed(["runtimeId"], { runtimeId: RUNTIME_ID }));
export const AGENT_MCP_TEMPLATES_OUTPUT_SCHEMA = freeze(closed(["runtime", "revision", "consent", "templates", "changes"], {
  runtime: RUNTIME, revision: REVISION, consent: { enum: ["allowed", "off"] },
  templates: { type: "array", maxItems: 3, items: closed(["transport", "persistence", "fields", "availability"], {
    transport: { enum: ["stdio", "http", "sse"] }, persistence: OFFERS,
    fields: closed(["cwd", "env", "headers", "ref"], { cwd: BOOL, env: BOOL, headers: BOOL, ref: { type: "array", maxItems: 2, uniqueItems: true, items: PERSISTENCE } }), availability: AVAILABILITY,
  }) },
  changes: { type: "array", maxItems: 3, items: closed(["op", "persistence", "availability"], {
    op: { enum: ["enable", "disable", "remove"] }, persistence: OFFERS, availability: AVAILABILITY,
  }) },
}));
export const AGENT_MCP_CHANGE_INPUT_SCHEMA = freeze({ oneOf: [
  closed(["runtimeId", "key", "templates", "op", "persistence", "definition"], { ...HEAD, op: { const: "create" }, definition: DEFINITION, replace: ROW }),
  closed(["runtimeId", "key", "templates", "op", "persistence", "revision", "resourceId"], {
    ...HEAD, op: { enum: ["enable", "disable", "remove"] }, revision: REVISION, resourceId: RESOURCE_ID,
  }),
] });
const STATE = { oneOf: [
  closed(["status"], { status: { enum: ["pending", "applying", "applied"] } }),
  closed(["status", "reason", "executed"], { status: { const: "refused" }, reason: { enum: [...AGENT_MCP_CHANGE_REASONS] }, executed: BOOL }),
  closed(["status", "final"], { status: { const: "unknown" }, final: BOOL }),
] };
export const AGENT_MCP_CHANGE_OUTPUT_SCHEMA = freeze(closed(["runtime", "key", "state"], {
  runtime: RUNTIME, key: KEY, state: STATE,
  evidence: closed(["durable", "live"], {
    durable: { enum: ["proved", "absent", "not-applicable", "unknown"] }, live: { enum: ["proved", "absent", "next-start", "unknown"] },
    connection: { enum: ["connected", "connecting", "needs-auth", "failed", "disabled"] },
  }),
}));
export const AGENT_MCP_CHANGE_STATE_INPUT_SCHEMA = freeze(closed(["runtimeId", "key"], { runtimeId: RUNTIME_ID, key: KEY }));
export const AGENT_MCP_CHANGE_STATE_OUTPUT_SCHEMA = AGENT_MCP_CHANGE_OUTPUT_SCHEMA;

const LOOPBACK_HOST = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/i;

/** Why a definition breaks a rule the schema cannot state, or undefined. Never quotes the definition:
 *  the answer names the rule only. */
export function mcpDefinitionDefect(definition: McpDefinition): string | undefined {
  if (definition.name === "cotal" || definition.name.startsWith("cotal-")) return "the name is reserved";
  if (definition.server.transport === "stdio" && definition.server.command.trim() === "") return "the command is blank";
  const bytes = (s: string): number => new TextEncoder().encode(s).length;
  const s = definition.server;
  const values: string[] = [];
  let names: string[] = [];
  if (s.transport === "stdio") {
    values.push(s.command, ...(s.args ?? []), ...(s.cwd !== undefined ? [s.cwd] : []));
    names = Object.keys(s.env ?? {});
    for (const slot of Object.values(s.env ?? {})) if ("value" in slot) values.push(slot.value);
    // Names that differ only by case collide on a case-insensitive host environment.
    if (new Set(names.map((n) => n.toUpperCase())).size !== names.length) return "two env names differ only by case";
  } else {
    let url: URL;
    try { url = new URL(s.url); } catch { return "the URL does not parse"; }
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password || url.hash) return "the URL is not a plain http or https address";
    // Headers and query values cross the network in clear text over http, so http stays on this computer.
    if (url.protocol === "http:" && !LOOPBACK_HOST.test(url.hostname)) return "an http URL must name this computer; use https";
    names = Object.keys(s.headers ?? {});
    const lower = names.map((n) => n.toLowerCase());
    if (new Set(lower).size !== names.length) return "two header names differ only by case";
    if (lower.some((n) => AGENT_MCP_FORBIDDEN_HEADERS.includes(n))) return "a header name is not allowed";
    for (const slot of Object.values(s.headers ?? {})) {
      if (!("value" in slot)) continue;
      // What an HTTP header can carry: Latin-1, no control character but tab.
      if (/[\u0000-\u0008\u000a-\u001f\u007f]|[^\u0000-\u00ff]/.test(slot.value)) return "a header value is not one HTTP can carry";
      values.push(slot.value);
    }
  }
  if (values.some((v) => bytes(v) > AGENT_MCP_VALUE_MAX_BYTES)) return `a value is over ${AGENT_MCP_VALUE_MAX_BYTES} bytes`;
  return undefined;
}
