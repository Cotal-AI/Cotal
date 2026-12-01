/** `harness-sessions` (Manager revision 59): the saved sessions a harness keeps for `cwd` on this
 *  manager's host, each named by an opaque `ncs1_` handle that only a `spawn`'s `resume` on this
 *  instance resolves, and the seat modes the connector's launch catalog offers. Owner-only: minted
 *  only into a person's interactive manager view. */
export const HARNESS_SESSIONS_INPUT_SCHEMA = {
  type: "object", additionalProperties: false, required: ["agent", "cwd"],
  properties: {
    agent: { type: "string", minLength: 1, maxLength: 64 },
    cwd: { type: "string", minLength: 1, maxLength: 1024 },
    cursor: { type: "string", pattern: "^[A-Za-z0-9_-]{24,96}$" },
    limit: { type: "integer", minimum: 1, maximum: 32 },
  },
} as const;
export const HARNESS_SESSIONS_OUTPUT_SCHEMA = {
  type: "object", additionalProperties: false, required: ["sessions"],
  properties: {
    modes: {
      type: "array", minItems: 1, maxItems: 8,
      items: {
        type: "object", additionalProperties: false, required: ["id", "label"],
        properties: { id: { type: "string", pattern: "^[a-z0-9-]{1,32}$" }, label: { type: "string", minLength: 1, maxLength: 80 } },
      },
    },
    sessions: {
      oneOf: [
        {
          type: "object", additionalProperties: false, required: ["supported", "items"],
          properties: {
            supported: { const: true },
            items: {
              type: "array", maxItems: 32,
              items: {
                type: "object", additionalProperties: false, required: ["handle", "title", "state"],
                properties: {
                  handle: { type: "string", pattern: "^ncs1_[A-Za-z0-9_-]{24,96}$" },
                  title: { type: "string", minLength: 1, maxLength: 120 },
                  updatedAt: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$" },
                  state: { enum: ["saved", "active", "archived", "unknown"] },
                },
              },
            },
          },
        },
        {
          type: "object", additionalProperties: false, required: ["supported", "reason"],
          properties: { supported: { const: false }, reason: { type: "string", minLength: 1 } },
        },
      ],
    },
    nextCursor: { type: "string", pattern: "^[A-Za-z0-9_-]{24,96}$" },
  },
} as const;
