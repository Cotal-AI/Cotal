export const WAKE_INPUT_SCHEMA = { type: "object", additionalProperties: false, properties: {} } as const;

export const SLEEP_INPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: { now: { const: true } },
} as const;

const identity = {
  name: { type: "string", minLength: 1 },
  lifecycleUid: { type: "string", minLength: 1 },
} as const;
const milliseconds = () => ({ type: "integer", minimum: 0 }) as const;

export const STOP_KEEP_CHAT_OUTPUT_SCHEMA = {
  type: "object", additionalProperties: false, required: ["name", "lifecycleUid", "stopped"],
  properties: { ...identity, stopped: { const: true }, savedChat: {
    type: "object", additionalProperties: false, required: ["title", "handle"],
    properties: { title: { const: "Saved conversation" }, handle: { type: "string", pattern: "^ncs1_[A-Za-z0-9_-]{24,96}$" } },
  } },
} as const;

export const SLEEP_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["name", "lifecycleUid", "asleepAt"],
  properties: { ...identity, asleepAt: milliseconds(), wakeBy: milliseconds() },
} as const;

export const WAKE_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["name", "lifecycleUid", "asleepForMs", "conversation"],
  properties: { ...identity, asleepForMs: milliseconds(), conversation: { enum: ["same", "fresh"] } },
} as const;
