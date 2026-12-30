import { DISPLAY_LABEL_COMMANDS, DISPLAY_LABEL_LIST_MANY, DISPLAY_LABEL_PURGE, DISPLAY_LABEL_PURGE_SCOPE, TAGS_CAPABILITY } from "./display-label-commands.js";
import { serviceContractTable } from "./schema-profile.js";
import { MAX_CHANNEL_LENGTH } from "./subject-grammar.js";

const channel = {
  type: "string", minLength: 1, maxLength: MAX_CHANNEL_LENGTH,
  pattern: "^[A-Za-z0-9_-][A-Za-z0-9_.-]*$",
  not: { pattern: "^[A-Za-z0-9_.-]*\\.(?:\\.|$)" },
};
const bare = { type: "string", maxLength: 64, pattern: "^[a-z0-9][a-z0-9_-]{0,63}$" };
const valued = { type: "string", maxLength: 129, pattern: "^[a-z0-9][a-z0-9_-]{0,63}:[a-z0-9][a-z0-9_-]{0,63}$" };
const tag = { anyOf: [bare, valued] };
const displayLabelPatterns = tag.anyOf.map(({ pattern }) => new RegExp(pattern));
const PERSONA_TAG_LIMIT = 32;
export const PERSONA_TAGS_SCHEMA = { type: "array", maxItems: PERSONA_TAG_LIMIT, uniqueItems: true, items: tag } as const;
const labelVersion = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
export const DISPLAY_LABEL_BATCH_LIMIT = 50;
export const DISPLAY_LABEL_BATCH_LIMIT_DETAIL = "ai.cotal.tags.channel-label-batch-limit";
export const DISPLAY_LABEL_READ_FAILED_DETAIL = "ai.cotal.tags.channel-label-read-failed";
export const DISPLAY_LABEL_RESTORED_READ_ONLY_DETAIL = "ai.cotal.tags.channel-label-restored-read-only";
export const DISPLAY_LABEL_SEAL_OWED_DETAIL = "ai.cotal.tags.channel-label-seal-owed";

function closed(properties: Record<string, unknown>, optional: Record<string, unknown> = {}) {
  return { type: "object", additionalProperties: false, required: Object.keys(properties), properties: { ...properties, ...optional } };
}

export type DisplayLabelRestore = { restored: true; readOnly: true } & (
  { history: "snapshot"; cut: string | null } | { history: "empty"; cut: null }
);

export type DisplayLabelRow = { channel: string; labelVersion: number; labels: string[] };
export type DisplayLabelListData = DisplayLabelRow & { restore?: DisplayLabelRestore };
export type DisplayLabelBatchData = { channels: DisplayLabelRow[]; restore?: DisplayLabelRestore };
export type DisplayLabelEditData = { channel: string; labelVersion: number; status: "stored" | "unchanged" };
/** `held` lists the tags of the category that the channel has already. */
export type DisplayLabelClaimData = DisplayLabelEditData | { channel: string; labelVersion: number; status: "taken"; held: string[] };

const restore = closed({
  restored: { const: true }, readOnly: { const: true }, history: { enum: ["snapshot", "empty"] },
  cut: { anyOf: [{ type: "null" }, { type: "string", pattern: "^(?:[0-9]{4}|[+-][0-9]{6})-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\\.[0-9]{3}Z$" }] },
});
const restoreMember = { restore: { ...restore, if: { properties: { history: { const: "empty" } } }, then: { properties: { cut: { type: "null" } } } } };
const labelList = { channel, labelVersion, labels: { type: "array", items: tag, maxItems: 64, uniqueItems: true } };
const editOutput = closed({ channel, labelVersion, status: { type: "string", enum: ["stored", "unchanged"] } });
const claimOutput = {
  ...closed({ channel, labelVersion, status: { type: "string", enum: ["stored", "unchanged", "taken"] } },
    { held: { type: "array", items: valued, minItems: 1, maxItems: 64, uniqueItems: true } }),
  if: { properties: { status: { const: "taken" } } }, then: { required: ["held"] }, else: { properties: { held: false } },
};
const singleRows = (Object.keys(DISPLAY_LABEL_COMMANDS) as Array<keyof typeof DISPLAY_LABEL_COMMANDS>).map((action) => {
  const name = DISPLAY_LABEL_COMMANDS[action];
  return {
    name, handler: name, capability: TAGS_CAPABILITY, targeted: false,
    input: closed(action === "list" ? { channel } : { channel, tag: action === "set" || action === "claim" ? valued : tag }),
    output: action === "list" ? closed(labelList, restoreMember) : action === "claim" ? claimOutput : editOutput,
  };
});

function freezeSchema<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeSchema(child);
    Object.freeze(value);
  }
  return value;
}

export const displayLabelRows = freezeSchema([...singleRows, {
  name: DISPLAY_LABEL_LIST_MANY, handler: DISPLAY_LABEL_LIST_MANY, capability: TAGS_CAPABILITY, targeted: false,
  input: closed({ channels: { type: "array", items: channel, minItems: 1, maxItems: DISPLAY_LABEL_BATCH_LIMIT, uniqueItems: true } }),
  output: closed({ channels: { type: "array", items: closed(labelList), maxItems: DISPLAY_LABEL_BATCH_LIMIT } }, restoreMember),
} as const, {
  name: DISPLAY_LABEL_PURGE, handler: DISPLAY_LABEL_PURGE, capability: DISPLAY_LABEL_PURGE_SCOPE, targeted: false,
  input: closed({ channel }), output: closed({ channel, result: { enum: ["cleared", "restored-empty", "lost"] } }),
} as const] as const);

export type DisplayLabelCommand = typeof displayLabelRows[number]["name"];

export const DISPLAY_LABEL_CONTRACTS = serviceContractTable(displayLabelRows).contracts;

export function validDisplayLabel(label: unknown): label is string {
  return typeof label === "string" && displayLabelPatterns.some(pattern => pattern.test(label));
}

/** Validate an explicit wire argument. Persona files keep their own, more permissive format. */
export function parsePersonaTags(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (Array.isArray(value) && value.length <= PERSONA_TAG_LIMIT) {
    const tags: unknown[] = [...value];
    if (tags.every(validDisplayLabel) && new Set(tags).size === tags.length) return tags;
  }
  throw new Error(`tags: expected at most ${PERSONA_TAG_LIMIT} distinct tags, each a channel label such as code or area:billing`);
}
