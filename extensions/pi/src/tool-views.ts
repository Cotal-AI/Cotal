/**
 * How a pi tool call reads (SPEC 13.19), from that call's own `arguments`: the view the mapper puts
 * on its `TOOL_CALL_ARGS` event.
 *
 * pi's `edit` takes one span or, in later versions, a list of them in `edits`. Tools an extension
 * adds, MCP tools and any tool not listed get no view.
 */
import { boundedView, editView, executeView, readView, searchView, viewDiff, viewString, writeView } from "@cotal-ai/connector-core";
import type { ToolView } from "@cotal-ai/core";

type Args = Record<string, unknown>;

const TABLE: Record<string, (a: Args) => ToolView> = {
  bash: (a) => executeView(a.command, "bash"),
  read: (a) => readView(viewString(a.path), "read", a.offset),
  write: (a) => writeView(viewString(a.path), "write", a.content),
  edit: (a) => {
    const path = viewString(a.path);
    const spans = Array.isArray(a.edits) ? (a.edits as Args[]) : [a];
    return editView(path, "edit", path ? spans.filter((e) => typeof e.oldText === "string" && typeof e.newText === "string").map((e) => viewDiff(path, e.oldText as string, e.newText as string)) : []);
  },
  grep: (a) => searchView(viewString(a.pattern), "grep", viewString(a.path)),
  find: (a) => searchView(viewString(a.pattern), "find", viewString(a.path)),
  ls: (a) => searchView(viewString(a.path), "ls", viewString(a.path)),
};

/** `cotal` carrying the view of one tool call, or nothing when the tool has none. */
export function piViewMeta(name: string, args: unknown): { cotal?: { view: ToolView } } {
  if (!Object.hasOwn(TABLE, name) || typeof args !== "object" || args === null || Array.isArray(args)) return {};
  const view = boundedView(TABLE[name]!(args as Args));
  return view ? { cotal: { view } } : {};
}
