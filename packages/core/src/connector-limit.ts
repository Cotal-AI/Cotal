import type { Connector } from "./connector.js";

/** What would make a capability available that a connector's sessions serve none of here.
 *  `harness`: the application has no such capability, and nothing Cotal ships changes that.
 *  `cotal`: Cotal's connector does not provide it here, and a Cotal update may.
 *  A third-party connector names its own cause with a reverse-DNS token under a domain it controls. */
export type ConnectorLimitCause = "harness" | "cotal" | `${string}.${string}`;

/** Why a connector's sessions serve none of a capability here. It explains a false flag and grants
 *  nothing: a reader decides from the flag. */
export interface ConnectorLimit {
  readonly cause: ConnectorLimitCause;
}

// The grammar is `^(?:harness|cotal)$|^[a-z0-9-]+(\.[a-z0-9-]+)+$`, at most 64 characters. The
// safe-pattern profile refuses a repeated group that holds a quantifier, so the dotted form is
// written as a run of label characters and dots with no two dots in a row.
const CAUSE_PATTERN = "^(?:harness|cotal)$|^[a-z0-9-]+\\.[a-z0-9.-]*[a-z0-9-]$";
const DOUBLE_DOT_PATTERN = "^.*\\.\\.";
const CAUSE_MAX = 64;
const CAUSE = new RegExp(CAUSE_PATTERN, "u");
const DOUBLE_DOT = new RegExp(DOUBLE_DOT_PATTERN, "u");

/** The closed JSON Schema of one {@link ConnectorLimit}, frozen because served contracts embed it. */
export const CONNECTOR_LIMIT_SCHEMA = deepFreeze({
  type: "object",
  additionalProperties: false,
  required: ["cause"],
  properties: {
    cause: { type: "string", minLength: 1, maxLength: CAUSE_MAX, pattern: CAUSE_PATTERN, not: { pattern: DOUBLE_DOT_PATTERN } },
  },
} as const);

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

/** `raw` as a frozen copy of a {@link ConnectorLimit}, or what is wrong with it. `cause` must be an
 *  own data property, so it is read once and no getter runs. */
function checkedLimit(raw: unknown): ConnectorLimit | string {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "it is not an object";
  if (Object.keys(raw).some((key) => key !== "cause")) return "it has a field other than cause";
  const own = Object.getOwnPropertyDescriptor(raw, "cause");
  const cause: unknown = own && "value" in own ? own.value : undefined;
  if (typeof cause !== "string" || cause.length > CAUSE_MAX || !CAUSE.test(cause) || DOUBLE_DOT.test(cause))
    return "its cause must be harness, cotal, or a lower-case reverse-DNS token of at most 64 characters";
  return Object.freeze({ cause: cause as ConnectorLimitCause });
}

/** What is wrong with `raw` as a {@link ConnectorLimit}, or undefined when it is one. */
export function connectorLimitProblem(raw: unknown): string | undefined {
  const checked = checkedLimit(raw);
  return typeof checked === "string" ? checked : undefined;
}

/** A connector's `prompts` declaration, checked: whether its sessions serve their harness's tool
 *  permissions, and the limit it declares in their place. Throws, naming the connector, for any
 *  value other than absent, `true` or a valid limit, so a malformed declaration never reads as
 *  either fact. */
export function connectorPrompts(connector: Pick<Connector, "name" | "prompts">): { prompts: boolean; limit?: ConnectorLimit } {
  const declared: unknown = connector.prompts;
  if (declared === undefined) return { prompts: false };
  if (declared === true) return { prompts: true };
  const limit = checkedLimit(declared);
  if (typeof limit === "string") throw new Error(`connector ${connector.name} declares prompts as neither true nor a valid limit: ${limit}`);
  return { prompts: false, limit };
}
