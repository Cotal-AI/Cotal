import { assertDerivedOwnerToken, assertLifecycleToken, assertValidOwnerToken, isDerivedOwner } from "./subject-grammar.js";

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";
const AGENT_UID = /^ag_[a-z2-7]{26}$/;

/** Read the canonical permanent agent ID. It carries no authority. */
export function parseAgentUid(value: unknown): string {
  if (typeof value !== "string" || value.length !== 29 || !AGENT_UID.test(value)) {
    throw new TypeError("Expected an agent ID with ag_ and 26 lowercase base32 characters.");
  }
  return value;
}

/** Test the operation ID shared by identity linking and the managed actor ledger. */
export function isLinkOperationId(value: unknown): value is string {
  return typeof value === "string" && value.length === 32 && /^[0-9a-f]{32}$/.test(value);
}

/** Draw a random ID with 130 bits of entropy. This does not reserve it or issue anything. */
export function mintAgentUid(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(26));
  return `ag_${Array.from(bytes, byte => BASE32[byte & 31]).join("")}`;
}

export function agentIdentityKey(agentUid: string): string {
  return `agentid.${parseAgentUid(agentUid)}`;
}

/** The last committed link. The lifecycle, not the actor alias, identifies the run. */
export interface AgentIdentityLink {
  lifecycleUid: string;
  actor: string;
  linkedAt: number;
  via: "mint" | "owner" | "launcher";
}

/** The closed `agentid.<agentUid>` v1 record. */
export interface AgentIdentityRecord {
  v: 1;
  agentUid: string;
  owner: string;
  state: "active" | "revoked";
  linkSeq: number;
  current: AgentIdentityLink;
  createdAt: number;
  revokedAt?: number;
  /** Registration that first launched this agent, when recorded by the authority. */
  firstLaunchRegistrationId?: string;
}

function closed(value: unknown, required: string[], optional: string[] = []): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  return required.every(key => Object.hasOwn(value, key)) && Reflect.ownKeys(value).every(key => {
    if (typeof key !== "string" || (!required.includes(key) && !optional.includes(key))) return false;
    const field = Object.getOwnPropertyDescriptor(value, key);
    return field?.enumerable === true && Object.hasOwn(field, "value");
  });
}

const positiveInt = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0;
const registrationId = (s: unknown): s is string =>
  typeof s === "string" && s.length > 0 && s.length <= 64 && !/[^A-Za-z0-9_-]/.test(s);

function validRun(run: { lifecycleUid: unknown; actor: unknown }): boolean {
  if (typeof run.lifecycleUid !== "string" || typeof run.actor !== "string") return false;
  try {
    assertLifecycleToken(run.lifecycleUid);
    assertValidOwnerToken(run.actor);
    return true;
  } catch {
    return false;
  }
}

function validLink(link: unknown): link is AgentIdentityLink {
  return closed(link, ["lifecycleUid", "actor", "linkedAt", "via"]) &&
    validRun({ lifecycleUid: link.lifecycleUid, actor: link.actor }) && positiveInt(link.linkedAt) &&
    (link.via === "mint" || link.via === "owner" || link.via === "launcher");
}

/** Read a v1 record against its storage key. Unknown fields or versions are errors. */
export function parseAgentIdentityRecord(key: string, raw: unknown): AgentIdentityRecord {
  if (!closed(raw, ["v", "agentUid", "owner", "state", "linkSeq", "current", "createdAt"],
    ["revokedAt", "firstLaunchRegistrationId"]) || raw.v !== 1 || typeof raw.agentUid !== "string" ||
    key !== agentIdentityKey(raw.agentUid) || typeof raw.owner !== "string" || !positiveInt(raw.linkSeq) ||
    !positiveInt(raw.createdAt) || !validLink(raw.current) ||
    (Object.hasOwn(raw, "firstLaunchRegistrationId") && !registrationId(raw.firstLaunchRegistrationId)) ||
    (raw.state === "active" ? Object.hasOwn(raw, "revokedAt") :
      raw.state !== "revoked" || !Object.hasOwn(raw, "revokedAt") || !positiveInt(raw.revokedAt))) {
    throw new TypeError("Expected a closed v1 agent identity record matching its key.");
  }
  try {
    assertDerivedOwnerToken(raw.owner);
  } catch {
    throw new TypeError("Expected a derived owner token in the agent identity record.");
  }
  return raw as unknown as AgentIdentityRecord;
}

export function agentChainKey(agentUid: string): string {
  return `agentchain.${parseAgentUid(agentUid)}`;
}

/** One starter of an agent: an agent by permanent ID, or a person by person key. */
export type AgentChainEntry = { kind: "agent"; id: string } | { kind: "person"; id: string };

/**
 * The closed, create-only `agentchain.<agentUid>` v1 record: the chain a first link records. It is
 * written before that link's identity record, and the link is committed only once the authority
 * also records its winner, so the record alone does not show a committed link.
 */
export interface AgentChainRecord {
  v: 1;
  agentUid: string;
  startChain: AgentChainEntry[];
}

function chainEntry(entry: unknown): AgentChainEntry {
  if (!closed(entry, ["kind", "id"])) throw new TypeError("startChain entries hold kind and id and nothing else");
  const { kind, id } = entry;
  if (kind === "agent" && typeof id === "string" && AGENT_UID.test(id)) return { kind, id };
  if (kind === "person" && typeof id === "string" && isDerivedOwner(id)) return { kind, id };
  throw new TypeError("startChain entries are an agent with a permanent agent ID or a person with a person key");
}

/** The elements of a dense plain array: no hole, no accessor, no extra property, no other prototype. */
function plainList(value: unknown): unknown[] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype || Reflect.ownKeys(value).length !== value.length + 1) {
    throw new TypeError("startChain must be a dense plain list of entities");
  }
  return Array.from({ length: value.length }, (_, i) => {
    const field = Object.getOwnPropertyDescriptor(value, String(i));
    if (!field || !field.enumerable || !Object.hasOwn(field, "value")) throw new TypeError("startChain must be a dense plain list of entities");
    const item: unknown = field.value;
    return item;
  });
}

/**
 * Read a recorded chain of the agent `agentUid`: nearest starter first, a person only last, no entity
 * twice, never the agent itself. The list must be a dense plain array of closed plain entries.
 * Anything else is an error, since a chain that breaks this is unreadable. The result is a fresh copy.
 * `agentUid` is `undefined` only for a managed row that records no permanent agent ID. Such a row
 * cannot name itself, and every other rule holds for it.
 */
export function parseAgentStartChain(value: unknown, agentUid: string | undefined): AgentChainEntry[] {
  if (agentUid !== undefined) parseAgentUid(agentUid);
  const chain = plainList(value).map(chainEntry);
  if (chain.some((entry, i) => entry.kind === "person" && i !== chain.length - 1)) throw new TypeError("startChain has a person before its last entry");
  if (new Set(chain.map(entry => `${entry.kind}:${entry.id}`)).size !== chain.length) throw new TypeError("startChain repeats an entity");
  if (chain.some(entry => entry.kind === "agent" && entry.id === agentUid)) throw new TypeError("startChain names the agent itself");
  return chain;
}

/** Read a v1 chain record against its storage key. Unknown fields or versions are errors. */
export function parseAgentChainRecord(key: string, raw: unknown): AgentChainRecord {
  if (!closed(raw, ["v", "agentUid", "startChain"]) || raw.v !== 1 || typeof raw.agentUid !== "string" ||
    key !== agentChainKey(raw.agentUid)) {
    throw new TypeError("Expected a closed v1 agent chain record matching its key.");
  }
  return { v: 1, agentUid: raw.agentUid, startChain: parseAgentStartChain(raw.startChain, raw.agentUid) };
}

/** Facts resolved by the authority. These are not client inputs or proof of authorization. */
export interface AgentLinkRequest {
  agentUid: string;
  owner: string;
  authority: "owner" | "launcher" | "agent" | "none";
  actor: string;
  lifecycleUid: string;
  now: number;
  operationId: string;
  /** Settled means the authority verified termination and eviction of the last committed run. */
  predecessor: "settled" | "live" | "unknown";
  /** Null means the authority observed no winner. Unknown observations must not be passed as null. */
  winner: { state: "occupied" | "pending"; operationId: string; actor: string; lifecycleUid: string } | null;
}

/**
 * Compute a candidate only. The caller must pin its observations and fence any durable update
 * before release. This function does not authenticate, reserve, persist or issue credentials.
 */
export function decideAgentLink(record: AgentIdentityRecord, req: AgentLinkRequest):
  { kind: "link"; record: AgentIdentityRecord; changed: boolean } | { kind: "conflict" } | { kind: "refuse" } | { kind: "unavailable" } {
  const via = req.authority;
  if (via !== "owner" && via !== "launcher") return { kind: "refuse" };
  let stored: AgentIdentityRecord;
  try {
    stored = parseAgentIdentityRecord(agentIdentityKey(req.agentUid), record);
  } catch {
    return { kind: "refuse" };
  }
  if (stored.owner !== req.owner || stored.state !== "active" || !validRun(req) ||
    !positiveInt(req.now) || !isLinkOperationId(req.operationId)) return { kind: "refuse" };

  const { current } = stored;
  const { winner } = req;
  if (winner !== null && (!winner || !validRun(winner) || !isLinkOperationId(winner.operationId))) return { kind: "refuse" };
  const exactWinner = winner !== null && winner.operationId === req.operationId &&
    winner.lifecycleUid === req.lifecycleUid && winner.actor === req.actor;
  if (winner?.state === "occupied") {
    if (winner.lifecycleUid !== current.lifecycleUid || winner.actor !== current.actor) return { kind: "refuse" };
    if (req.predecessor === "unknown") return { kind: "unavailable" };
    if (req.predecessor !== "live") return { kind: "refuse" };
    if (exactWinner) return { kind: "link", record: stored, changed: false };
    return { kind: "conflict" };
  }
  if (winner !== null && (winner.state !== "pending" || !exactWinner)) return { kind: "refuse" };
  if (req.predecessor === "live") return { kind: "conflict" };
  if (req.predecessor === "unknown") return { kind: "unavailable" };
  if (req.predecessor !== "settled" || !Number.isSafeInteger(stored.linkSeq + 1)) return { kind: "refuse" };
  if (req.lifecycleUid === current.lifecycleUid) return { kind: "conflict" };
  return {
    kind: "link",
    changed: true,
    record: {
      ...stored,
      linkSeq: stored.linkSeq + 1,
      current: { lifecycleUid: req.lifecycleUid, actor: req.actor, linkedAt: req.now, via },
    },
  };
}
