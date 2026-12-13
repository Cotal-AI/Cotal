import { canonicalRoot, terminalWidth } from "@cotal-ai/workspace";
import { cotalRoot } from "../lib/paths.js";
import { c, hang } from "../ui.js";

function notice(line: string): void {
  for (const wrapped of hang("", line, terminalWidth(process.stderr), c.dim)) console.error(wrapped);
}

/** Say that a fresh folder became its own root because the `.cotal` above it is empty. A human line, so a
 *  --json run, which keeps both streams for its receipt, prints none. */
export function noteSplitRoot(json: boolean): void {
  if (!json) notice("up is using this folder as its own project root, because the .cotal in a folder above it is empty. To use another prepared folder, run up with --root <dir>.");
}

/** Name, once per run and on stderr, a root `up` found above the folder it was started in. A --json,
 *  --dry-run or quiet restore run names nothing. Re-entries carry the mark, so they do not repeat it. */
export function noteFoundRoot(values: { root?: string; json?: boolean; "dry-run"?: boolean; __rootNoted?: boolean }, invokedFrom: string, quietRestore: boolean): void {
  if (values.root !== undefined || values.__rootNoted || values.json === true || values["dry-run"] === true || quietRestore) return;
  if (canonicalRoot(cotalRoot()) === canonicalRoot(invokedFrom)) return;
  values.__rootNoted = true;
  notice("up is using the project root in a folder above this one. To choose the root, run up with --root <dir>.");
}
