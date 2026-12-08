/**
 * How a Codex tool call reads (SPEC 13.19), from that call's own arguments: the view the mapper
 * puts on its `TOOL_CALL_ARGS` event.
 *
 * A function call's arguments are a JSON object. A custom tool call's input is a bare string, which
 * this reads as `input`, as `apply_patch` takes its patch envelope. A call code mode's script made
 * carries Codex's own change list for a file change. `update_plan` gets no view, because its plan is
 * the session's to-do list. MCP tools and any tool not listed get none.
 */
import { boundedView, executeView, filesView, patchView, readView, viewDiff, viewString } from "@cotal-ai/connector-core";
import type { ToolView, ToolViewDiff } from "@cotal-ai/core";

type Args = Record<string, unknown>;

/** One file's unified diff (`@@` hunks) as one diff. Lines before the first hunk are headers. */
function unifiedDiff(path: string, text: string): ToolViewDiff {
  const oldLines: string[] = [];
  const newLines: string[] = [];
  let inHunk = false;
  for (const line of text.split("\n")) {
    if (line.startsWith("@@")) inHunk = true;
    else if (!inHunk) continue;
    else if (line.startsWith("+")) newLines.push(line.slice(1));
    else if (line.startsWith("-")) oldLines.push(line.slice(1));
    else if (line.startsWith(" ")) {
      oldLines.push(line.slice(1));
      newLines.push(line.slice(1));
    }
  }
  return viewDiff(path, oldLines.join("\n"), newLines.join("\n"));
}

/** Codex's change list: an added or deleted file is its raw contents, an update a unified diff. */
function changeDiffs(changes: unknown[]): ToolViewDiff[] {
  return changes.flatMap((raw) => {
    const c = typeof raw === "object" && raw !== null ? (raw as Args) : {};
    const path = viewString(c.path);
    const kind = (c.kind as Args | undefined)?.type;
    if (!path || typeof c.diff !== "string") return [];
    return [kind === "add" ? viewDiff(path, null, c.diff) : kind === "delete" ? viewDiff(path, c.diff, "") : unifiedDiff(path, c.diff)];
  });
}

const TABLE: Record<string, (a: Args) => ToolView> = {
  exec_command: (a) => executeView(a.cmd, "exec_command"),
  shell_command: (a) => executeView(a.command, "shell_command"),
  shell: (a) => executeView(Array.isArray(a.command) && a.command[0] === "bash" && a.command[1] === "-lc" ? a.command[2] : a.command, "shell"),
  write_stdin: () => ({ kind: "execute", title: "Write to the running command" }),
  apply_patch: (a) => (Array.isArray(a.changes) ? filesView(changeDiffs(a.changes), "apply_patch") : patchView(a.input, "apply_patch")),
  view_image: (a) => readView(viewString(a.path), "view_image"),
};

/** The arguments as the table reads them: a JSON object as parsed, any other text as `input`. */
function argsOf(args: unknown): Args | undefined {
  if (typeof args === "object" && args !== null && !Array.isArray(args)) return args as Args;
  if (typeof args !== "string") return undefined;
  try {
    const parsed: unknown = JSON.parse(args);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) return parsed as Args;
  } catch {
    // A bare string, as a custom tool's input is.
  }
  return { input: args };
}

/** The view of one call, from its name and its arguments as parsed or as raw text, or undefined
 *  when the tool has none. */
export function codexToolView(name: string, args: unknown): ToolView | undefined {
  if (!Object.hasOwn(TABLE, name)) return undefined;
  const a = argsOf(args);
  return a === undefined ? undefined : boundedView(TABLE[name]!(a));
}
