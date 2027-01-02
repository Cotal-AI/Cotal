export const WAKE_INPUT_SCHEMA = { type: "object", additionalProperties: false, properties: {} } as const;

export const SLEEP_INPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  maxProperties: 1,
  properties: { now: { const: true }, check: { const: true } },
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

const SLEEP_CHECK_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["background"],
  properties: {
    background: { enum: ["none", "unknown"] },
    terminals: { type: "integer", minimum: 0 },
    children: { type: "array", minItems: 1, items: identity.name },
    moreChildren: { const: true },
  },
} as const;

/** `check` answers whether the agent could sleep now. Every other reply says that it sleeps. */
export const AGENT_SESSION_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["name", "lifecycleUid"],
  properties: { ...identity, sessionId: { type: "string", pattern: "^[A-Za-z0-9_-]{1,128}$" } },
} as const;

export const SLEEP_OUTPUT_SCHEMA = {
  oneOf: [
    {
      type: "object",
      additionalProperties: false,
      required: ["name", "lifecycleUid", "asleepAt"],
      properties: { ...identity, asleepAt: milliseconds(), wakeBy: milliseconds() },
    },
    { type: "object", additionalProperties: false, required: ["name", "lifecycleUid", "check"], properties: { ...identity, check: SLEEP_CHECK_SCHEMA } },
  ],
} as const;

export const WAKE_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["name", "lifecycleUid", "asleepForMs", "conversation"],
  properties: { ...identity, asleepForMs: milliseconds(), conversation: { enum: ["same", "fresh"] } },
} as const;
