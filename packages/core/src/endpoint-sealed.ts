/**
 * Sealed commands on the principal route (SPEC 13.22): a command whose request body may carry a
 * secret. The rule keys on the command the subject addresses, never on the body, so it holds when the
 * body never parses. Before anything parses the body: the whole wire body is measured, decoded as
 * UTF-8 with a fatal decoder, and refused when an object repeats a key. Every refusal the route then
 * sends for that command is replaced by one fixed message and one fixed detail, so no parser text,
 * schema path, property name or handler message reaches the caller.
 */
import { AGENT_CMD_MCP_CHANGE, AGENT_MCP_CHANGE_DETAIL, AGENT_MCP_CHANGE_MAX_BYTES, AGENT_MCP_CHANGE_REASONS, type McpChangeReason } from "./agent-mcp-schema.js";
import type { EndpointReply } from "./endpoint-envelope.js";
import type { EpEffectOutcome } from "./endpoint-error.js";

interface Sealed { readonly detail: string; readonly maxBytes: number; readonly reasons: readonly string[] }
const SEALED: ReadonlyMap<string, Sealed> = new Map([
  [`agent\u0000${AGENT_CMD_MCP_CHANGE}`, { detail: AGENT_MCP_CHANGE_DETAIL, maxBytes: AGENT_MCP_CHANGE_MAX_BYTES, reasons: AGENT_MCP_CHANGE_REASONS }],
]);

/** The seal of `endpoint`.`command`, or undefined for an ordinary command. */
export function sealedCommand(endpoint: string, command: string): Sealed | undefined {
  return SEALED.get(`${endpoint}\u0000${command}`);
}

/** The fixed refusal a sealed command sends. `reason` is one of the seal's own reasons. */
export function sealedError(seal: Sealed, code: string, reason: string, outcome: EpEffectOutcome | undefined): NonNullable<EndpointReply["error"]> {
  const r = seal.reasons.includes(reason) ? reason : "internal";
  return { code, message: `refused (${r})`, details: [{ kind: seal.detail, reason: r }], ...(outcome !== undefined ? { outcome } : {}) };
}

/** Why the raw body may not be parsed at all, or undefined. */
export function sealedBodyFault(seal: Sealed, data: Uint8Array): "envelope" | undefined {
  if (data.byteLength > seal.maxBytes) return "envelope";
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    return "envelope";
  }
  return jsonRepeatsKey(text) ? "envelope" : undefined;
}

/** Replace a reply's refusal with the seal's fixed one. A refusal that already carries the seal's
 *  detail keeps its reason; any other becomes `schema` for a `bad-request` and `internal` otherwise. */
export function sealReply(seal: Sealed, reply: EndpointReply): EndpointReply {
  if (reply.ok || !reply.error) return reply;
  const own = reply.error.details?.find((d) => d.kind === seal.detail);
  const reason = typeof own?.reason === "string" ? own.reason as McpChangeReason : reply.error.code === "bad-request" ? "schema" : "internal";
  return { ...reply, error: sealedError(seal, reply.error.code, reason, reply.error.outcome) };
}

/** Whether a JSON text has an object that names a key twice. A text that is not JSON answers false:
 *  the parser refuses it next. Keys compare after JSON unescaping, as a parser would collapse them. */
export function jsonRepeatsKey(text: string): boolean {
  const stack: (Set<string> | null)[] = [];
  let i = 0;
  let expectKey = false;
  while (i < text.length) {
    const c = text[i]!;
    if (c === "\"") {
      let j = i + 1;
      while (j < text.length && text[j] !== "\"") j += text[j] === "\\" ? 2 : 1;
      const top = stack[stack.length - 1];
      if (expectKey && top) {
        let key: string;
        try { key = JSON.parse(text.slice(i, j + 1)) as string; } catch { return false; }
        if (top.has(key)) return true;
        top.add(key);
      }
      expectKey = false;
      i = j + 1;
      continue;
    }
    if (c === "{") { stack.push(new Set()); expectKey = true; }
    else if (c === "[") { stack.push(null); expectKey = false; }
    else if (c === "}" || c === "]") { stack.pop(); expectKey = false; }
    else if (c === ",") expectKey = stack[stack.length - 1] instanceof Set;
    i++;
  }
  return false;
}
