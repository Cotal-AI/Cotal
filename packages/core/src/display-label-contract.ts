import { DISPLAY_LABEL_COMMANDS, DISPLAY_LABEL_LIST_MANY, TAGS_CAPABILITY } from "./display-label-commands.js";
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
const labelVersion = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
export const DISPLAY_LABEL_BATCH_LIMIT = 50;
export const DISPLAY_LABEL_BATCH_LIMIT_DETAIL = "ai.cotal.tags.channel-label-batch-limit";
export const DISPLAY_LABEL_READ_FAILED_DETAIL = "ai.cotal.tags.channel-label-read-failed";

function closed(properties: Record<string, unknown>) {
  return { type: "object", additionalProperties: false, required: Object.keys(properties), properties };
}

const labelList = closed({ channel, labelVersion, labels: { type: "array", items: tag, maxItems: 64, uniqueItems: true } });
const singleRows = (Object.keys(DISPLAY_LABEL_COMMANDS) as Array<keyof typeof DISPLAY_LABEL_COMMANDS>).map((action) => {
  const name = DISPLAY_LABEL_COMMANDS[action];
  return {
    name, handler: name, capability: TAGS_CAPABILITY, targeted: false,
    input: closed(action === "list" ? { channel } : { channel, tag: action === "set" ? valued : tag }),
    output: action === "list" ? labelList : closed({ channel, labelVersion, status: { type: "string", enum: ["stored", "unchanged"] } }),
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
  output: closed({ channels: { type: "array", items: labelList, maxItems: DISPLAY_LABEL_BATCH_LIMIT } }),
} as const] as const);

export type DisplayLabelCommand = typeof DISPLAY_LABEL_COMMANDS[keyof typeof DISPLAY_LABEL_COMMANDS] | typeof DISPLAY_LABEL_LIST_MANY;

export const DISPLAY_LABEL_CONTRACTS = serviceContractTable(displayLabelRows).contracts;

export function validDisplayLabel(label: unknown): label is string {
  return typeof label === "string" && /^[a-z0-9][a-z0-9_-]{0,63}(?::[a-z0-9][a-z0-9_-]{0,63})?$/.test(label);
}
