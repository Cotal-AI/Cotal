/** Admin maintenance inputs pin the coordination keys. The shared resume parser validates the
 *  open inventory object in the handler. */
export const ATTEMPT_INPUT_SCHEMA = {
  type: "object", additionalProperties: false, required: ["attemptId"],
  properties: { attemptId: { type: "string", minLength: 1 } },
} as const;

export const PRESERVATION_PREPARE_INPUT_SCHEMA = {
  ...ATTEMPT_INPUT_SCHEMA,
  properties: { ...ATTEMPT_INPUT_SCHEMA.properties, resumeVersion: { const: 3 } },
} as const;

export const RESUME_INPUT_SCHEMA = {
  type: "object", additionalProperties: false, required: ["attemptId", "inventory"],
  properties: { attemptId: { type: "string", minLength: 1 }, inventory: { type: "object" } },
} as const;

export const FINALIZE_INPUT_SCHEMA = {
  type: "object", additionalProperties: false, required: ["attemptId", "durableCommitToken"],
  properties: { attemptId: { type: "string", minLength: 1 }, durableCommitToken: { type: "string", minLength: 1 } },
} as const;
