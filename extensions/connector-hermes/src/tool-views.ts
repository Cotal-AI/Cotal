/**
 * How a Hermes tool call reads (SPEC 13.19), from that call's own arguments: the view the mapper
 * puts on its `TOOL_CALL_ARGS` event.
 *
 * Hermes hands a call's arguments over as JSON text. Its `patch` replaces one span unless `mode` is
 * `patch`, which takes a patch envelope. `todo` gets no view: it merges into or deletes from the list
 * before it, so one call's arguments are not the plan. MCP tools and any tool not listed get none.
 */
import { boundedView, editView, executeView, fetchView, patchView, readView, searchView, viewDiff, viewString, writeView } from "@cotal-ai/connector-core";
import type { ToolView } from "@cotal-ai/core";

type Args = Record<string, unknown>;

const TABLE: Record<string, (a: Args) => ToolView> = {
  terminal: (a) => executeView(a.command, "terminal"),
  read_file: (a) => readView(viewString(a.path), "read_file", a.offset),
  write_file: (a) => writeView(viewString(a.path), "write_file", a.content),
  patch: (a) => {
    if (a.mode === "patch") return patchView(a.patch, "patch");
    const path = viewString(a.path);
    return editView(path, "patch", path && typeof a.old_string === "string" && typeof a.new_string === "string" ? [viewDiff(path, a.old_string, a.new_string)] : []);
  },
  search_files: (a) => searchView(viewString(a.pattern), "search_files", viewString(a.path)),
  web_search: (a) => fetchView(viewString(a.query), "web_search"),
  web_extract: (a) => fetchView(Array.isArray(a.urls) && a.urls.length === 1 ? viewString(a.urls[0]) : undefined, "web_extract"),
};

/** `cotal` carrying the view of one tool call, or nothing when the tool has none or its arguments
 *  are not a JSON object. */
export function hermesViewMeta(name: string, args: string): { cotal?: { view: ToolView } } {
  if (!Object.hasOwn(TABLE, name)) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(args);
  } catch {
    return {};
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
  const view = boundedView(TABLE[name]!(parsed as Args));
  return view ? { cotal: { view } } : {};
}
