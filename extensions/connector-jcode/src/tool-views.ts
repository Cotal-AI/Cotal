/**
 * How a Jcode tool call reads (SPEC 13.19), from that call's own `input`: the view the mapper puts
 * on its `TOOL_CALL_ARGS` event.
 *
 * Jcode 0.99 edits one span and later versions take a list of them in `edits`. `todo` gets no view,
 * because its list is the session's plan. MCP tools, Cotal's own tools and any tool not listed get
 * none.
 */
import { boundedView, editView, executeView, fetchView, patchView, readView, searchView, viewDiff, viewString, writeView } from "@cotal-ai/connector-core";
import type { ToolView } from "@cotal-ai/core";

type Input = Record<string, unknown>;

const TABLE: Record<string, (a: Input) => ToolView> = {
  bash: (a) => executeView(a.command, "bash"),
  read: (a) => readView(viewString(a.file_path), "read", a.offset),
  ls: (a) => searchView(viewString(a.path), "ls", viewString(a.path)),
  agentgrep: (a) => searchView(viewString(a.query), "agentgrep"),
  write: (a) => writeView(viewString(a.file_path), "write", a.content),
  edit: (a) => {
    const path = viewString(a.file_path);
    const spans = Array.isArray(a.edits) ? (a.edits as Input[]) : [a];
    return editView(path, "edit", path ? spans.filter((e) => typeof e.old_string === "string" && typeof e.new_string === "string").map((e) => viewDiff(path, e.old_string as string, e.new_string as string)) : []);
  },
  apply_patch: (a) => patchView(a.patch_text, "apply_patch"),
  webfetch: (a) => fetchView(viewString(a.url), "webfetch"),
  websearch: (a) => fetchView(viewString(a.query), "websearch"),
};

/** `cotal` carrying the view of one tool call, or nothing when the tool has none. */
export function jcodeViewMeta(name: unknown, input: unknown): { cotal?: { view: ToolView } } {
  if (typeof name !== "string" || !Object.hasOwn(TABLE, name) || typeof input !== "object" || input === null || Array.isArray(input)) return {};
  const view = boundedView(TABLE[name]!(input as Input));
  return view ? { cotal: { view } } : {};
}
