/**
 * Builders for a tool call's view (SPEC 13.19), shared by every connector's mapper.
 *
 * A connector knows its harness's tool names and argument shapes and calls these with values it
 * read from one call's own arguments. Nothing here names a harness or a tool. Every builder answers
 * a view inside core's closed shape: a title is one line cut to its bound, and lists keep at most
 * their bound. A diff too large for the payload frame is the emitter's to drop, with the view.
 */
import { TOOL_VIEW_DIFFS_MAX, TOOL_VIEW_LOCATIONS_MAX, TOOL_VIEW_PATH_MAX, TOOL_VIEW_TITLE_MAX, toolViewDefect, type ToolView, type ToolViewDiff, type ToolViewLocation } from "@cotal-ai/core";

/** A non-empty string, or undefined. */
export const viewString = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);

/** `text` as one line of at most `max` code points, with an ellipsis when it was cut. */
export function oneLine(text: string, max = TOOL_VIEW_TITLE_MAX): string {
  const line = text.replace(/\s+/g, " ").trim();
  const points = Array.from(line);
  return points.length > max ? `${points.slice(0, max - 1).join("")}…` : line;
}

const usablePath = (path: string | undefined): path is string => path !== undefined && Array.from(path).length <= TOOL_VIEW_PATH_MAX;

/** A file location, with its line when the call names a positive whole one. */
export function viewLocation(path: string, line?: unknown): ToolViewLocation {
  return { path, ...(typeof line === "number" && Number.isSafeInteger(line) && line > 0 ? { line } : {}) };
}

/** One file edit. `oldText` null is a whole-file write. */
export const viewDiff = (path: string, oldText: string | null, newText: string): ToolViewDiff => ({ path, oldText, newText });

/** The view as given when it is inside core's closed shape, else undefined. A mapper attaches
 *  only what this answers. */
export function boundedView(view: ToolView): ToolView | undefined {
  const bounded: ToolView = {
    kind: view.kind,
    title: oneLine(view.title) || view.kind,
    ...(view.locations?.length ? { locations: view.locations.slice(0, TOOL_VIEW_LOCATIONS_MAX) } : {}),
    ...(view.diffs?.length ? { diffs: view.diffs.slice(0, TOOL_VIEW_DIFFS_MAX) } : {}),
  };
  return toolViewDefect(bounded) === undefined ? bounded : undefined;
}

/** A command the call runs. `command` is a string or an argument list. */
export function executeView(command: unknown, name: string): ToolView {
  const text = Array.isArray(command) ? command.filter((c) => typeof c === "string").join(" ") : viewString(command);
  return { kind: "execute", title: text ? oneLine(text) : name };
}

/** A file the call reads, from `line` when it names one. */
export function readView(path: string | undefined, name: string, line?: unknown): ToolView {
  return usablePath(path) ? { kind: "read", title: `Read ${path}`, locations: [viewLocation(path, line)] } : { kind: "read", title: name };
}

/** A search for `what`, in `path` when the call names one. */
export function searchView(what: string | undefined, name: string, path?: string): ToolView {
  return { kind: "search", title: what ? `${name} ${oneLine(what, 200)}` : name, ...(usablePath(path) ? { locations: [viewLocation(path)] } : {}) };
}

/** A fetch of `url`, or a web search for it. */
export function fetchView(url: string | undefined, name: string): ToolView {
  return { kind: "fetch", title: url ? `${name} ${oneLine(url, 200)}` : name };
}

/** Edits to one file. */
export function editView(path: string | undefined, name: string, diffs: ToolViewDiff[] = []): ToolView {
  if (!usablePath(path)) return { kind: "edit", title: name };
  return { kind: "edit", title: `Edit ${path}`, locations: [viewLocation(path)], ...(diffs.length ? { diffs } : {}) };
}

/** A whole-file write, as a diff from nothing: the call's arguments do not hold the text it replaced. */
export function writeView(path: string | undefined, name: string, content: unknown): ToolView {
  if (!usablePath(path)) return { kind: "edit", title: name };
  return { ...editView(path, name, typeof content === "string" ? [viewDiff(path, null, content)] : []), title: `Write ${path}` };
}

/** Edits across files, one diff per file change. */
export function filesView(files: ToolViewDiff[], name: string): ToolView {
  const usable = files.filter((f) => usablePath(f.path));
  const paths = [...new Set(usable.map((f) => f.path))];
  return {
    kind: "edit",
    title: paths.length === 1 ? `Edit ${paths[0]}` : paths.length > 1 ? `Edit ${paths.length} files` : name,
    ...(paths.length ? { locations: paths.map((path) => viewLocation(path)) } : {}),
    ...(usable.length ? { diffs: usable } : {}),
  };
}

/** A `*** Begin Patch` envelope as one diff per file. Each hunk's context and removed lines are the
 *  old text, its context and added lines the new text. An added file has no old text, a deleted
 *  one no new text. */
export function patchEnvelopeDiffs(patch: string): ToolViewDiff[] {
  const out: { path: string; oldLines: string[]; newLines: string[]; added: boolean; deleted: boolean }[] = [];
  let cur: (typeof out)[number] | undefined;
  for (const line of patch.split("\n")) {
    const file = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(line);
    if (file) {
      cur = { path: file[2]!.trim(), oldLines: [], newLines: [], added: file[1] === "Add", deleted: file[1] === "Delete" };
      out.push(cur);
      continue;
    }
    if (!cur || line.startsWith("***") || line.startsWith("@@")) continue;
    if (line.startsWith("+")) cur.newLines.push(line.slice(1));
    else if (line.startsWith("-")) cur.oldLines.push(line.slice(1));
    else if (line.startsWith(" ")) {
      cur.oldLines.push(line.slice(1));
      cur.newLines.push(line.slice(1));
    }
  }
  return out.map((f) => viewDiff(f.path, f.added ? null : f.oldLines.join("\n"), f.deleted ? "" : f.newLines.join("\n")));
}

/** A patch envelope as an edit view. */
export function patchView(patch: unknown, name: string): ToolView {
  return filesView(typeof patch === "string" ? patchEnvelopeDiffs(patch) : [], name);
}
