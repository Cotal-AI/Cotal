export const SLEEP_WAKE_INPUT_SCHEMA = { type: "object", additionalProperties: false, properties: {} } as const;

const seat = {
  name: { type: "string", minLength: 1 },
  lifecycleUid: { type: "string", minLength: 1 },
  sessionId: { type: "string", minLength: 1 },
} as const;
const milliseconds = { type: "integer", minimum: 0 } as const;

export const SLEEP_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["name", "lifecycleUid", "sessionId", "asleepAt"],
  properties: { ...seat, asleepAt: milliseconds, wakeBy: milliseconds },
} as const;

export const WAKE_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["name", "lifecycleUid", "sessionId", "asleepForMs", "conversation"],
  properties: {
    ...seat,
    asleepForMs: milliseconds,
    conversation: { enum: ["same", "fresh", "copy"] },
  },
} as const;
