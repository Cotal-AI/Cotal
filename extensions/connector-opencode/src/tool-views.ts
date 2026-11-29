/**
 * How an OpenCode tool call reads (SPEC 13.19), from that call's own input: the view both mappers
 * put on its `TOOL_CALL_ARGS` event.
 *
 * OpenCode 1.x names a file `filePath`, 2.x `path`, and this reads either. `todowrite` and `todoread`
 * get no view, because their list is the session's plan. MCP tools and any tool not listed get none.
 */
import { boundedView, editView, executeView, fetchView, patchView, readView, searchView, viewDiff, viewString, writeView } from "@cotal-ai/connector-core";
import type { ToolView } from "@cotal-ai/core";

type Input = Record<string, unknown>;

const filePath = (a: Input): string | undefined => viewString(a.filePath) ?? viewString(a.path);

const TABLE: Record<string, (a: Input) => ToolView> = {
  bash: (a) => executeView(a.command, "bash"),
  shell: (a) => executeView(a.command, "shell"),
  execute: (a) => executeView(a.code, "execute"),
  read: (a) => readView(filePath(a), "read", a.offset),
  write: (a) => writeView(filePath(a), "write", a.content),
  edit: (a) => {
    const path = filePath(a);
    return editView(path, "edit", path && typeof a.oldString === "string" && typeof a.newString === "string" ? [viewDiff(path, a.oldString, a.newString)] : []);
  },
  apply_patch: (a) => patchView(a.patchText, "apply_patch"),
  patch: (a) => patchView(a.patchText, "patch"),
  glob: (a) => searchView(viewString(a.pattern), "glob", viewString(a.path)),
  grep: (a) => searchView(viewString(a.pattern), "grep", viewString(a.path)),
  list: (a) => searchView(viewString(a.path), "list", viewString(a.path)),
  webfetch: (a) => fetchView(viewString(a.url), "webfetch"),
  websearch: (a) => fetchView(viewString(a.query), "websearch"),
};

/** The view of one tool call, or undefined when the tool has none. */
export function openCodeToolView(name: string | undefined, input: unknown): ToolView | undefined {
  if (!name || !Object.hasOwn(TABLE, name) || typeof input !== "object" || input === null || Array.isArray(input)) return undefined;
  return boundedView(TABLE[name]!(input as Input));
}

/** `cotal` carrying a tool call's view, or nothing when it has none. */
export const openCodeViewMeta = (name: string | undefined, input: unknown): { cotal?: { view: ToolView } } => {
  const view = openCodeToolView(name, input);
  return view ? { cotal: { view } } : {};
};
