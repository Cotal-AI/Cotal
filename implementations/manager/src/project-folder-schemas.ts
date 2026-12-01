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
