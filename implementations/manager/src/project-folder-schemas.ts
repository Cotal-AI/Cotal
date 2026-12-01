import { PREPARE_DIR_REASONS } from "@cotal-ai/core";
/** The `make-dir` contract schemas (SPEC §9). It names a parent directory on the Manager's host,
 *  which it resolves as `resolve-cwd` does, and answers the canonical folder a spawn then takes as
 *  its cwd. */
export const MAKE_DIR_INPUT_SCHEMA = {
  type: "object", additionalProperties: false, required: ["parent", "name"],
  properties: { parent: { type: "string", minLength: 1 }, name: { type: "string", minLength: 1, maxLength: 255 } },
} as const;
export const MAKE_DIR_OUTPUT_SCHEMA = {
  type: "object", additionalProperties: false, required: ["path"],
  properties: { path: { type: "string" } },
} as const;

const ID_TOKEN = { type: "string", pattern: "^[A-Za-z0-9_-]{1,64}$" } as const;
const REASON = { enum: [...PREPARE_DIR_REASONS] } as const;
const closed = <P extends Record<string, unknown>>(properties: P) => ({ type: "object", additionalProperties: false, required: Object.keys(properties), properties }) as const;

/** The `prepare-dir` contract schemas (SPEC §9). The caller is the envelope's, never a field. A
 *  caller polls a job by sending the same request again. */
export const PREPARE_DIR_INPUT_SCHEMA = closed({
  source: ID_TOKEN,
  parent: { type: "string", minLength: 1 },
  args: { type: "object", maxProperties: 32, propertyNames: { maxLength: 64 }, additionalProperties: { type: "string", maxLength: 4096 } },
  requestKey: ID_TOKEN,
});
export const PREPARE_DIR_OUTPUT_SCHEMA = {
  oneOf: [
    closed({ state: { const: "refused" }, reason: REASON, detail: { type: "string" } }),
    closed({ state: { const: "running" }, jobId: { type: "string" } }),
    closed({ state: { const: "done" }, jobId: { type: "string" }, path: { type: "string" }, reused: { type: "boolean" } }),
    closed({
      state: { const: "failed" }, jobId: { type: "string" }, reason: REASON,
      cleanup: { oneOf: [closed({ outcome: { enum: ["not-needed", "removed"] } }), closed({ outcome: { const: "left" }, path: { type: "string" } })] },
    }),
  ],
} as const;

/** The `status.folderSources` rows: each folder source with the arguments it takes and whether it
 *  works on this computer. */
export const FOLDER_SOURCES_STATUS_SCHEMA = {
  type: "array", maxItems: 64,
  items: closed({
    name: { type: "string", minLength: 1 },
    args: { type: "array", maxItems: 32, items: closed({ name: { type: "string", minLength: 1 }, required: { type: "boolean" }, label: { type: "string" } }) },
    availability: {
      oneOf: [
        closed({ state: { const: "available" } }),
        closed({ state: { const: "tool-missing" }, tool: { type: "string", minLength: 1 } }),
        closed({ state: { const: "unavailable" }, detail: { type: "string" } }),
      ],
    },
  }),
} as const;
