/**
 * A tool call's view (SPEC 13.19): how one call reads to a person, built by the connector that knows
 * its harness from that call's own arguments, so a client draws it without knowing the harness.
 *
 * It rides as `cotal.view` on the call's `TOOL_CALL_ARGS` event, which travels on the payload rail
 * only. The shape is closed and bounded here, node-free, so a browser reader and the emitter check
 * the same rule. A view is advisory display data: a reader that finds none, or one that fails
 * {@link toolViewDefect}, shows the call's name, arguments and result as given.
 */
import { hasLoneSurrogate } from "./canonical-json.js";
import type { ToolView } from "./types.js";

/** The kinds a view may name. The list is ACP's tool kinds, which every client this view is for
 *  already draws. */
export const TOOL_VIEW_KINDS = Object.freeze(["read", "edit", "delete", "move", "search", "execute", "think", "fetch", "switch_mode", "other"] as const);
/** A title is at most this many code points. */
export const TOOL_VIEW_TITLE_MAX = 256;
/** A path is at most this many code points. */
export const TOOL_VIEW_PATH_MAX = 4096;
/** A view names at most this many locations. */
export const TOOL_VIEW_LOCATIONS_MAX = 64;
/** A view carries at most this many diffs. */
export const TOOL_VIEW_DIFFS_MAX = 64;
/** A whole view, serialized as JSON, is at most this many UTF-8 bytes. The payload frame's own
 *  limit is usually smaller and is applied by the emitter to the arguments and the view together. */
export const TOOL_VIEW_MAX_BYTES = 1048576;

const VIEW_KEYS = new Set(["kind", "title", "locations", "diffs"]);
const LOCATION_KEYS = new Set(["path", "line"]);
const DIFF_KEYS = new Set(["path", "oldText", "newText"]);
const KINDS: ReadonlySet<string> = new Set(TOOL_VIEW_KINDS);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const codePoints = (s: string): number => {
  let n = 0;
  for (const _ of s) n++;
  return n;
};
const text = (v: unknown, max?: number): boolean => typeof v === "string" && !hasLoneSurrogate(v) && (max === undefined || codePoints(v) <= max);
const path = (v: unknown): boolean => text(v, TOOL_VIEW_PATH_MAX) && (v as string).length > 0;
const extraKey = (v: Record<string, unknown>, keys: ReadonlySet<string>): string | undefined => Object.keys(v).find((k) => !keys.has(k));

function locationDefect(v: unknown): string | undefined {
  if (!isRecord(v)) return "";
  const extra = extraKey(v, LOCATION_KEYS);
  if (extra !== undefined) return `.${extra}`;
  if (!path(v.path)) return ".path";
  if ("line" in v && !(Number.isSafeInteger(v.line) && (v.line as number) >= 1)) return ".line";
  return undefined;
}

function diffDefect(v: unknown): string | undefined {
  if (!isRecord(v)) return "";
  const extra = extraKey(v, DIFF_KEYS);
  if (extra !== undefined) return `.${extra}`;
  if (!path(v.path)) return ".path";
  if (!(v.oldText === null || text(v.oldText))) return ".oldText";
  if (!text(v.newText)) return ".newText";
  return undefined;
}

function listDefect(name: string, v: unknown, max: number, item: (v: unknown) => string | undefined): string | undefined {
  if (!Array.isArray(v) || v.length > max) return name;
  for (let i = 0; i < v.length; i++) {
    const defect = item(v[i]);
    if (defect !== undefined) return `${name}[${i}]${defect}`;
  }
  return undefined;
}

/**
 * Where a value leaves the closed view shape, as a path relative to the view (`""` for the view
 * itself, `title`, `locations[2].line`, `diffs[0].extra`), or `undefined` when it is a valid
 * {@link ToolView}. Never throws on plain data.
 */
export function toolViewDefect(v: unknown): string | undefined {
  if (!isRecord(v)) return "";
  const extra = extraKey(v, VIEW_KEYS);
  if (extra !== undefined) return extra;
  if (typeof v.kind !== "string" || !KINDS.has(v.kind)) return "kind";
  if (!text(v.title, TOOL_VIEW_TITLE_MAX) || (v.title as string).length === 0) return "title";
  if ("locations" in v) {
    const defect = listDefect("locations", v.locations, TOOL_VIEW_LOCATIONS_MAX, locationDefect);
    if (defect !== undefined) return defect;
  }
  if ("diffs" in v) {
    const defect = listDefect("diffs", v.diffs, TOOL_VIEW_DIFFS_MAX, diffDefect);
    if (defect !== undefined) return defect;
  }
  if (new TextEncoder().encode(JSON.stringify(v)).length > TOOL_VIEW_MAX_BYTES) return "";
  return undefined;
}

/** Whether a value is a valid {@link ToolView}. */
export function isToolView(v: unknown): v is ToolView {
  return toolViewDefect(v) === undefined;
}
