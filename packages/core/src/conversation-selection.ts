/**
 * What a signed-in conversation identity may ask for beyond its own event channel, and the exact
 * grant that request implies. One definition serves the native tool that collects the selection,
 * the client that sends it, and the check that compares what was issued, so the three cannot drift.
 *
 * A selection only ever narrows: the issuer admits an item when the requester's own parent grant
 * already holds it, refuses the whole request otherwise, and never falls back to the baseline.
 */
import { ARTIFACTS_READ_CAPABILITY } from "./endpoint-grants.js";
import { eventChannel } from "./event-channel.js";
import { assertValidChannel, assertValidRole } from "./subjects.js";

export type ConversationChannelAccess = "read" | "read-post";

export interface ConversationSelection {
  /** 2 adds the capability `artifacts-read` and nothing else. A client asks in version 1. An authority answers in
   *  version 2 only to a request that says it reads it, and a version 1 selection is never read as version 2. */
  v: 1 | 2;
  /** Ascending by channel, unique, at most {@link SELECTION_MAX_ITEMS}. A channel may be a pattern (`team.*`,
   *  `team.>`), which grants every channel it matches, including ones created later. */
  channels: { channel: string; access: ConversationChannelAccess }[];
  /** Non-null exactly when `role:<role>` is in {@link capabilities}. */
  role: string | null;
  /** Ascending and unique: `artifacts`, `run`, `spawn` or `role:<role>`, and in version 2 `artifacts-read`. */
  capabilities: string[];
  /** Always empty: no stock credential carries endpoint caller reach for a conversation. */
  endpoints: [];
}

export interface ConversationGrant {
  scope: string[];
  role: string | null;
  allowSubscribe: string[];
  allowPublish: string[];
  subscribe: [];
  /** Present, and empty, exactly when the grant derives from a selection: the one an identity was
   *  created with, or the one a person approved, empty included. */
  endpoints?: [];
}

/** Most channels one selection may name. */
export const SELECTION_MAX_ITEMS = 32;

const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Freeze a value and everything it holds, keeping its declared type. An exported collection that is
 *  not deep-frozen is a shared singleton any consumer can mutate for every other consumer in the
 *  process; `pnpm smoke:frozen-exports` refuses one. `agent-endpoint-schema.ts` keeps its own copy for
 *  the generated schemas. */
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value))
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  return Object.freeze(value);
}

function fail(message: string): never {
  throw new Error(`conversation selection: ${message}`);
}

function record(value: unknown, keys: readonly string[], what: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(`${what} must be an object`);
  const found = Object.keys(value);
  if (found.length !== keys.length || keys.some((k) => !found.includes(k))) fail(`${what} must have exactly ${keys.join(", ")}`);
  return value as Record<string, unknown>;
}

function list(value: unknown, what: string, max = Infinity): unknown[] {
  if (!Array.isArray(value)) fail(`${what} must be an array`);
  if (value.length > max) fail(`${what} has ${value.length} entries; at most ${max} are allowed`);
  return value;
}

/** Read the full live grant used by conversation resume, independent of the original selection. */
export function checkConversationResumeGrant(value: unknown): ConversationGrant {
  const grant = record(value, ["scope", "role", "allowSubscribe", "allowPublish", "subscribe", "endpoints"], "resume grant");
  const tokens = (field: string, valid: (item: string) => unknown): string[] => {
    const items = list(grant[field], field).map(item => {
      if (typeof item !== "string" || !valid(item)) fail(`${field} must contain valid tokens`);
      return item;
    });
    if (new Set(items).size !== items.length) fail(`${field} must not contain duplicates`);
    return items;
  };
  if (grant.role !== null && typeof grant.role !== "string") fail("role must be a role token or null");
  if (list(grant.subscribe, "subscribe").length || list(grant.endpoints, "endpoints").length)
    fail("resume subscribe and endpoints must be empty");
  return {
    scope: tokens("scope", item => /^[A-Za-z0-9_:-]+$/.test(item)),
    role: grant.role === null ? null : assertValidRole(grant.role),
    allowSubscribe: tokens("allowSubscribe", assertValidChannel),
    allowPublish: tokens("allowPublish", assertValidChannel),
    subscribe: [], endpoints: [],
  };
}

/** Refuse anything the issuer would refuse as malformed, so a request is either well-formed or not
 *  sent. Order is checked, not repaired: {@link conversationSelection} builds canonical input. */
export function checkConversationSelection(value: unknown): ConversationSelection {
  const s = record(value, ["v", "channels", "role", "capabilities", "endpoints"], "selection");
  if (s.v !== 1 && s.v !== 2) fail("v must be 1 or 2");
  const v = s.v;
  const channels = list(s.channels, "channels", SELECTION_MAX_ITEMS).map((raw) => {
    const c = record(raw, ["channel", "access"], "a channel entry");
    if (typeof c.channel !== "string") fail("a channel must be a string");
    assertValidChannel(c.channel);
    if (c.access !== "read" && c.access !== "read-post") fail(`channel "${c.channel}" access must be "read" or "read-post"`);
    return { channel: c.channel, access: c.access as ConversationChannelAccess };
  });
  if (s.role !== null && typeof s.role !== "string") fail("role must be a role token or null");
  const role = s.role === null ? null : assertValidRole(s.role as string);
  const capabilities = list(s.capabilities, "capabilities").map((item) => {
    if (item !== "run" && item !== "spawn" && item !== "artifacts" && !(v === 2 && item === ARTIFACTS_READ_CAPABILITY) &&
      !(typeof item === "string" && item.startsWith("role:")))
      fail(`capability ${JSON.stringify(item)} is not run, spawn, artifacts${v === 2 ? ", artifacts-read" : ""} or role:<role>`);
    const capability = item as string;
    if (capability.startsWith("role:")) assertValidRole(capability.slice(5));
    return capability;
  });
  const roles = capabilities.filter((c) => c.startsWith("role:"));
  if (role === null ? roles.length !== 0 : roles.length !== 1 || roles[0] !== `role:${role}`)
    fail("role must be set exactly when its role:<role> capability is selected, and no other role:<r> is allowed");
  if (list(s.endpoints, "endpoints").length)
    fail(`endpoint selection is not available in selection v${v}, so endpoints must be empty`);
  const ascending = (keys: string[], what: string) => {
    for (let i = 1; i < keys.length; i++)
      if (order(keys[i - 1]!, keys[i]!) >= 0) fail(`${what} must be unique and in ascending order`);
  };
  ascending(channels.map((c) => c.channel), "channels");
  ascending(capabilities, "capabilities");
  if (!channels.length && !capabilities.length)
    fail("it selects nothing; leave it out to connect with only your own event channel");
  return { v, channels, role, capabilities, endpoints: [] };
}

/** Build a canonical selection from a caller's unordered choices: a role adds its own `role:<r>`
 *  capability, and every list is sorted. Duplicates and malformed items are refused, never merged. */
export function conversationSelection(input: {
  channels?: { channel: string; access: ConversationChannelAccess }[];
  role?: string;
  capabilities?: ("run" | "spawn" | "artifacts")[];
}): ConversationSelection {
  const capabilities = [...(input.capabilities ?? []), ...(input.role !== undefined ? [`role:${input.role}`] : [])];
  return checkConversationSelection({
    v: 1,
    channels: [...(input.channels ?? [])].sort((a, b) => order(a.channel, b.channel)),
    role: input.role ?? null,
    capabilities: capabilities.sort(order),
    endpoints: [],
  });
}

/** What a host passes to `app-identity provision --selection` for an explicit `capabilities: []` with
 *  no channels and no role. It is not a selection: {@link checkConversationSelection} refuses it. The
 *  CLI opens a baseline request with it on a signed-in mesh and refuses it on every other, so an empty
 *  list never becomes a local default persona's full grant. */
export const CONVERSATION_BASELINE: ConversationSelection = deepFreeze({ v: 1, channels: [], role: null, capabilities: [], endpoints: [] });

/** What a creation request carries as `selectionVersions` to say that its client reads an approval in version 2. It
 *  asks for no permission. Sent only to an authority that advertises version 2, and only with a new request that
 *  carries a selection or may suggest one. */
export const CONVERSATION_SELECTION_VERSIONS: readonly [1, 2] = deepFreeze([1, 2] as const);

export const isConversationBaseline = (value: unknown): boolean => JSON.stringify(value) === JSON.stringify(CONVERSATION_BASELINE);

/** The capabilities a plain connect may suggest to the approval page. A suggestion is advisory: it is
 *  never part of a {@link ConversationSelection}, never a grant, and never refused for lack of access. */
export type ConversationSuggested = readonly ("run" | "spawn")[];

/** The one list stock sends: both items, ascending. */
export const CONVERSATION_SUGGESTED: ConversationSuggested = deepFreeze(["run", "spawn"]);

/** Accept only a non-empty, strictly ascending list of `run` and `spawn`, so the wire grammar is one
 *  rule: `["run"]`, `["spawn"]` or `["run","spawn"]`. An authority answers anything else with 400. */
export function checkConversationSuggested(value: unknown): ConversationSuggested {
  if (!Array.isArray(value) || !value.length) fail("suggested must be a non-empty list");
  const items = value.map((item) => {
    if (item !== "run" && item !== "spawn") fail(`suggested ${JSON.stringify(item)} is not run or spawn`);
    return item as "run" | "spawn";
  });
  for (let i = 1; i < items.length; i++)
    if (order(items[i - 1]!, items[i]!) >= 0) fail("suggested must be unique and in ascending order");
  return items;
}

/** The exact grant an identity created with `selection` holds, or the own-event-only baseline
 *  without one. The own event channel is always the first post entry and is never selectable. */
export function conversationGrant(principal: { owner: string; actor: string }, selection?: ConversationSelection): ConversationGrant {
  const own = eventChannel(principal);
  if (!selection) return { scope: [], role: null, allowSubscribe: [], allowPublish: [own], subscribe: [] };
  return {
    scope: [...selection.capabilities],
    role: selection.role,
    allowSubscribe: selection.channels.map((c) => c.channel),
    allowPublish: [own, ...selection.channels.filter((c) => c.access === "read-post").map((c) => c.channel)],
    subscribe: [],
    endpoints: [],
  };
}
