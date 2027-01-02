export const MAX_LIVE_RIGHTS_WAIT_MS = 25_000;
export const LIVE_RIGHTS_ASK_COMMAND = "ask-right";
/** Approval must land before the stock profile can mint the lifecycle-pinned request row. */
export const LIVE_RIGHTS_ASK_MINT_ENABLED = false;

export type LiveCapability = "artifacts" | "artifacts-read" | "spawn" | "run";
export type LiveRight = { kind: "channel"; action: "read" | "post"; channel: string } |
  { kind: "capability"; capability: LiveCapability };

export interface LiveRightsAskStatus {
  id: string;
  state: "pending" | "approved" | "denied" | "expired";
  revision: number;
  expiresAt: number;
}

export interface LiveRightsWireView {
  revision: number;
  scope: string[];
  allowSubscribe: string[];
  allowPublish: string[];
  ownAsks: LiveRightsAskStatus[];
}

export interface LiveRightsWireQuery {
  afterRevision?: number;
  waitMs?: number;
}

export interface LiveRightsWireAsk {
  rights: LiveRight[];
  reason: string;
}

const NATURAL = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER } as const;
const CHANNELS = { type: "array", maxItems: 1024, items: { type: "string", maxLength: 4096 } } as const;
export const RIGHTS_QUERY_SCHEMA = { type: "object", additionalProperties: false, properties: {
  afterRevision: NATURAL, waitMs: { type: "integer", minimum: 0, maximum: MAX_LIVE_RIGHTS_WAIT_MS },
} } as const;

export const RIGHTS_ASK_STATUS_SCHEMA = {
  type: "object", additionalProperties: false, required: ["id", "state", "revision", "expiresAt"], properties: {
    id: { type: "string", minLength: 1, maxLength: 128 }, state: { enum: ["pending", "approved", "denied", "expired"] },
    revision: NATURAL, expiresAt: NATURAL,
  },
} as const;

export const RIGHTS_VIEW_SCHEMA = { anyOf: [
  { const: "unavailable" },
  { type: "object", additionalProperties: false, required: ["revision", "scope", "allowSubscribe", "allowPublish", "ownAsks"], properties: {
    revision: NATURAL, scope: { type: "array", maxItems: 1024, items: { type: "string", maxLength: 128 } },
    allowSubscribe: CHANNELS, allowPublish: CHANNELS,
    ownAsks: { type: "array", maxItems: 256, items: RIGHTS_ASK_STATUS_SCHEMA },
  } },
] } as const;

export const RIGHTS_ASK_SCHEMA = {
  type: "object", additionalProperties: false, required: ["rights", "reason"], properties: {
    reason: { type: "string", minLength: 1, maxLength: 500 },
    rights: { type: "array", minItems: 1, maxItems: 2, items: { anyOf: [
      { type: "object", additionalProperties: false, required: ["kind", "action", "channel"], properties: {
        kind: { const: "channel" }, action: { enum: ["read", "post"] }, channel: { type: "string", minLength: 1, maxLength: 4096 },
      } },
      { type: "object", additionalProperties: false, required: ["kind", "capability"], properties: {
        kind: { const: "capability" }, capability: { enum: ["artifacts", "artifacts-read", "spawn", "run"] },
      } },
    ] } },
  },
} as const;
