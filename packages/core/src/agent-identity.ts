import { assertDerivedOwnerToken, assertLifecycleToken, assertValidOwnerToken } from "./subject-grammar.js";

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";
const AGENT_UID_BODY = /^[a-z2-7]{26}$/;
const agentUidBody = (value: unknown): value is string =>
  typeof value === "string" && value.length === 26 && AGENT_UID_BODY.test(value);

/** Parse a permanent agent ID into its canonical base32 body. It carries no authority. */
export function parseAgentUid(value: unknown): string {
  const body = typeof value === "string" && value.startsWith("ag_") ? value.slice(3) : null;
  if (!agentUidBody(body)) {
    throw new TypeError("Expected an agent ID with ag_ and 26 lowercase base32 characters.");
  }
  return body;
}

/** Format a canonical base32 body without normalizing or accepting any other shape. */
export function formatAgentUid(body: unknown): string {
  if (!agentUidBody(body)) {
    throw new TypeError("Expected 26 lowercase base32 characters for an agent ID.");
  }
  return `ag_${body}`;
}

/** Draw a random ID with 130 bits of entropy. This does not reserve it or issue anything. */
export function mintAgentUid(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(26));
  return formatAgentUid(Array.from(bytes, byte => BASE32[byte & 31]).join(""));
}

export function agentIdentityKey(agentUid: string): string {
  parseAgentUid(agentUid);
  return `agentid.${agentUid}`;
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
  launcherRegistrationId?: string;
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
const opaqueId = (s: unknown): s is string => typeof s === "string" && s.length > 0 && !/[^A-Za-z0-9_-]/.test(s);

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
    ["revokedAt", "launcherRegistrationId"]) || raw.v !== 1 || typeof raw.agentUid !== "string" ||
    key !== agentIdentityKey(raw.agentUid) || typeof raw.owner !== "string" || !positiveInt(raw.linkSeq) ||
    !positiveInt(raw.createdAt) || !validLink(raw.current) ||
    (Object.hasOwn(raw, "launcherRegistrationId") && !opaqueId(raw.launcherRegistrationId)) ||
    (raw.state === "active" ? Object.hasOwn(raw, "revokedAt") :
      raw.state !== "revoked" || !Object.hasOwn(raw, "revokedAt") || !positiveInt(raw.revokedAt))) {
    throw new TypeError("Expected a closed v1 agent identity record matching its key.");
  }
  assertDerivedOwnerToken(raw.owner);
  return raw as unknown as AgentIdentityRecord;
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
  { kind: "link"; record: AgentIdentityRecord; changed: boolean } | { kind: "conflict" } | { kind: "refuse" } {
  const via = req.authority;
  if (via !== "owner" && via !== "launcher") return { kind: "refuse" };
  let stored: AgentIdentityRecord;
  try {
    stored = parseAgentIdentityRecord(agentIdentityKey(req.agentUid), record);
  } catch {
    return { kind: "refuse" };
  }
  if (stored.owner !== req.owner || stored.state !== "active" || !validRun(req) ||
    !positiveInt(req.now) || !opaqueId(req.operationId)) return { kind: "refuse" };

  const { current } = stored;
  const { winner } = req;
  if (winner !== null && (!winner || !validRun(winner) || !opaqueId(winner.operationId))) return { kind: "refuse" };
  const exactWinner = winner !== null && winner.operationId === req.operationId &&
    winner.lifecycleUid === req.lifecycleUid && winner.actor === req.actor;
  if (winner?.state === "occupied") {
    if (req.predecessor !== "live" || winner.lifecycleUid !== current.lifecycleUid || winner.actor !== current.actor) {
      return { kind: "refuse" };
    }
    if (exactWinner) return { kind: "link", record: stored, changed: false };
    return { kind: "conflict" };
  }
  if (winner !== null && (winner.state !== "pending" || !exactWinner)) return { kind: "refuse" };
  if (req.predecessor === "live") return { kind: "conflict" };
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
