const HOST_PATH = { type: "string", minLength: 1, maxLength: 1024 } as const;
const CURSOR = { type: "string", pattern: "^[A-Za-z0-9_-]{1,1400}$" } as const;

/** The most bytes one `read-file` page carries, before the connection's own bound. */
export const FILE_PAGE_MAX_BYTES = 256 * 1024;
/** The `details[]` kind a file refusal carries, with its `reason`. */
export const FILE_REFUSAL_DETAIL = "ai.cotal.manager.file-refused";

/** `list-files` and `read-file` (revision 63) read the folders this Manager started a seat in, for
 *  the owner it runs for. Minted only into a person's interactive Manager view that holds `spawn`. */
export const LIST_FILES_INPUT_SCHEMA = {
  type: "object", additionalProperties: false, required: ["cwd"],
  properties: {
    cwd: HOST_PATH,
    path: HOST_PATH,
    includeHidden: { type: "boolean" },
    limit: { type: "integer", minimum: 1, maximum: 1000 },
    cursor: CURSOR,
  },
} as const;
export const LIST_FILES_OUTPUT_SCHEMA = {
  type: "object", additionalProperties: false, required: ["path", "entries", "truncated"],
  properties: {
    path: HOST_PATH,
    entries: {
      type: "array", maxItems: 1000,
      items: {
        type: "object", additionalProperties: false, required: ["name", "kind", "size", "modifiedAt"],
        properties: {
          name: { type: "string", minLength: 1, maxLength: 1024 },
          kind: { enum: ["file", "directory", "symlink", "other"] },
          size: { type: "integer", minimum: 0 },
          modifiedAt: { type: "string", minLength: 20, maxLength: 32 },
        },
      },
    },
    truncated: { type: "boolean" },
    nextCursor: CURSOR,
  },
} as const;
export const READ_FILE_INPUT_SCHEMA = {
  type: "object", additionalProperties: false, required: ["cwd", "path"],
  properties: {
    cwd: HOST_PATH,
    path: HOST_PATH,
    offset: { type: "integer", minimum: 0 },
    length: { type: "integer", minimum: 4, maximum: FILE_PAGE_MAX_BYTES },
  },
} as const;
export const READ_FILE_OUTPUT_SCHEMA = {
  type: "object", additionalProperties: false, required: ["path", "size", "offset", "text", "truncated"],
  properties: {
    path: HOST_PATH,
    size: { type: "integer", minimum: 0 },
    offset: { type: "integer", minimum: 0 },
    text: { type: "string" },
    truncated: { type: "boolean" },
  },
} as const;
