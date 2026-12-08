/**
 * How a Claude Code tool call reads (SPEC 13.19), from that call's own `input`: the view the mapper
 * puts on its `TOOL_CALL_ARGS` event.
 *
 * Only tools whose arguments say what they do are listed. A tool missing from the table, a to-do
 * tool (`TodoWrite`, and `TaskCreate` and `TaskUpdate`, whose reading needs the task number a
 * result carries), and every MCP tool get no view, and a client shows them from their name,
 * arguments and result.
 */
import { boundedView, editView, executeView, fetchView, readView, searchView, viewDiff, viewString, writeView } from "@cotal-ai/connector-core";
import type { ToolView } from "@cotal-ai/core";

type Input = Record<string, unknown>;

const TABLE: Record<string, (a: Input) => ToolView> = {
  Bash: (a) => executeView(a.command, "Bash"),
  Read: (a) => readView(viewString(a.file_path), "Read", a.offset),
  Write: (a) => writeView(viewString(a.file_path), "Write", a.content),
  Edit: (a) => {
    const path = viewString(a.file_path);
    return editView(path, "Edit", path && typeof a.old_string === "string" && typeof a.new_string === "string" ? [viewDiff(path, a.old_string, a.new_string)] : []);
  },
  MultiEdit: (a) => {
    const path = viewString(a.file_path);
    const edits = Array.isArray(a.edits) ? (a.edits as Input[]) : [];
    return editView(path, "MultiEdit", path ? edits.filter((e) => typeof e.old_string === "string" && typeof e.new_string === "string").map((e) => viewDiff(path, e.old_string as string, e.new_string as string)) : []);
  },
  NotebookEdit: (a) => editView(viewString(a.notebook_path), "NotebookEdit"),
  Glob: (a) => searchView(viewString(a.pattern), "Glob", viewString(a.path)),
  Grep: (a) => searchView(viewString(a.pattern), "Grep", viewString(a.path)),
  LS: (a) => searchView(viewString(a.path), "LS", viewString(a.path)),
  WebFetch: (a) => fetchView(viewString(a.url), "WebFetch"),
  WebSearch: (a) => fetchView(viewString(a.query), "WebSearch"),
  ExitPlanMode: () => ({ kind: "switch_mode", title: "Ready to code?" }),
};

/** The view of one `tool_use` block, or undefined when the tool has none. */
export function claudeToolView(name: string | undefined, input: unknown): ToolView | undefined {
  if (!name || !Object.hasOwn(TABLE, name) || typeof input !== "object" || input === null || Array.isArray(input)) return undefined;
  return boundedView(TABLE[name]!(input as Input));
}
