import { buildClusterArtifacts, buildClusterDocument } from "./endpoint-cluster.js";
import { serviceContractTable } from "./schema-profile.js";
import { LIVE_RIGHTS_ASK_COMMAND, RIGHTS_ASK_SCHEMA, RIGHTS_ASK_STATUS_SCHEMA, RIGHTS_QUERY_SCHEMA, RIGHTS_VIEW_SCHEMA } from "./live-rights-wire.js";

export const LIVE_CHANNEL_ENDPOINT = "delivery";
export const LIVE_CHANNEL_FOLLOW = "follow";
export const LIVE_CHANNEL_FOLLOW_MAX_MEMBERSHIPS = 32;
export const LIVE_CHANNEL_WAIT_MS = 25_000;
export const MEDIATED_POST_MAX_PAYLOAD = 1_048_576;

export interface LiveChannelJoin {
  cursor: number;
  generation: string;
}

export interface LiveChannelPage {
  entries: { sequence: number; message: string }[];
  cursor: number;
  complete: boolean;
}

export interface LiveFollowPosition extends LiveChannelJoin { channel: string }
export interface LiveFollowPage extends LiveFollowPosition {
  state: "ready" | "ended" | "unavailable" | "reset";
  entries: LiveChannelPage["entries"];
  oversized?: number;
}
export interface LiveFollowReply { pages: LiveFollowPage[]; retry?: true }

const CHANNEL = { type: "string", minLength: 1, maxLength: 4096 } as const;
const SEQUENCE = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER } as const;
const MEMBERSHIP = { type: "string", minLength: 26, maxLength: 32, pattern: "^[a-z0-9]+$" } as const;
const LIMIT = { type: "integer", minimum: 1, maximum: 100 } as const;
const input = (extra: object = {}) => ({
  type: "object", additionalProperties: false, required: ["channel"], properties: { channel: CHANNEL, ...extra },
} as const);
const empty = { type: "object", additionalProperties: false, properties: {} } as const;

const LIST_INPUT = { anyOf: [input({ limit: LIMIT }),
  { ...input({ limit: LIMIT, after: SEQUENCE, generation: MEMBERSHIP }), required: ["channel", "after", "generation"] },
  { type: "object", additionalProperties: false, required: ["rights"], properties: { rights: RIGHTS_QUERY_SCHEMA } },
] } as const;

const READ_ROWS = [
  { name: "join", capability: "delivery.read", targeted: false, input: input(),
    output: { type: "object", additionalProperties: false, required: ["cursor", "generation"], properties: { cursor: SEQUENCE, generation: MEMBERSHIP } } },
  { name: "leave", capability: "delivery.read", targeted: false, input: {
    ...input({ generation: MEMBERSHIP }), required: ["channel", "generation"],
  }, output: empty },
  { name: "list", capability: "delivery.read", targeted: false, input: LIST_INPUT, output: { anyOf: [
    { type: "object", additionalProperties: false, required: ["entries", "cursor", "complete"], properties: {
      entries: { type: "array", maxItems: 100, items: {
        type: "object", additionalProperties: false, required: ["sequence", "message"], properties: {
          sequence: SEQUENCE, message: { type: "string", minLength: 2, maxLength: MEDIATED_POST_MAX_PAYLOAD },
        },
      } },
      cursor: SEQUENCE, complete: { type: "boolean" },
    } },
    { type: "object", additionalProperties: false, required: ["rights"], properties: { rights: RIGHTS_VIEW_SCHEMA } },
  ] } },
] as const;

const POST_INPUT = {
  ...input({ id: { type: "string", minLength: 1, maxLength: 64 }, content: { type: "string", minLength: 2, maxLength: MEDIATED_POST_MAX_PAYLOAD } }),
  required: ["channel", "id", "content"],
} as const;
const POST_RECEIPT = {
  type: "object", additionalProperties: false, required: ["sequence", "duplicate", "message"], properties: {
    sequence: SEQUENCE, duplicate: { type: "boolean" }, message: { type: "string", minLength: 2, maxLength: MEDIATED_POST_MAX_PAYLOAD },
  },
} as const;
const POST_ROW = {
  name: "post", capability: "delivery.post", targeted: false,
  input: { anyOf: [POST_INPUT, { ...input({ check: { const: true } }), required: ["channel", "check"] }] },
  output: { anyOf: [POST_RECEIPT, { type: "object", additionalProperties: false, required: ["decision"], properties: { decision: { const: "allowed" } } }] },
} as const;

const ASK_ROW = { name: LIVE_RIGHTS_ASK_COMMAND, capability: "delivery.ask", targeted: false,
  input: RIGHTS_ASK_SCHEMA, output: RIGHTS_ASK_STATUS_SCHEMA } as const;

export const LIVE_CHANNEL_LIST_CONTRACTS = serviceContractTable([{ name: "list", input: LIST_INPUT, output: READ_ROWS[2].output }]).contracts;

const position = { channel: CHANNEL, generation: MEMBERSHIP, cursor: SEQUENCE } as const;
const FOLLOW_ROW = {
  name: LIVE_CHANNEL_FOLLOW, capability: "delivery.follow", targeted: false,
  input: { type: "object", additionalProperties: false, required: ["memberships"], properties: {
    memberships: { type: "array", minItems: 1, maxItems: LIVE_CHANNEL_FOLLOW_MAX_MEMBERSHIPS, items: {
      type: "object", additionalProperties: false, required: Object.keys(position), properties: position,
    } },
  } },
  output: { type: "object", additionalProperties: false, required: ["pages"], properties: {
    retry: { const: true },
    pages: { type: "array", maxItems: LIVE_CHANNEL_FOLLOW_MAX_MEMBERSHIPS, items: {
      type: "object", additionalProperties: false, required: [...Object.keys(position), "state", "entries"], properties: {
        ...position, state: { enum: ["ready", "ended", "unavailable", "reset"] }, oversized: SEQUENCE,
        entries: READ_ROWS[2].output.anyOf[0].properties.entries,
      },
    } },
  } },
} as const;
export const LIVE_CHANNEL_FOLLOW_CONTRACTS = serviceContractTable([FOLLOW_ROW]).contracts;

export function liveChannelContracts(postEnabled = false, askEnabled = false, followEnabled = false) {
  const rows = [...READ_ROWS, ...(postEnabled ? [POST_ROW] : []), ...(askEnabled ? [ASK_ROW] : []), ...(followEnabled ? [FOLLOW_ROW] : [])];
  const table = serviceContractTable(rows);
  return { cluster: buildClusterArtifacts(buildClusterDocument("ai.cotal.delivery", followEnabled ? 6 : postEnabled ? 5 : 4, rows)), ...table };
}
