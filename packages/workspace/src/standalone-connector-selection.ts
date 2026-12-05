import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseExtensionsManifestBytes } from "./extensions.js";
import type { Selection } from "./connector-selection-record.js";

/** A broken per-release pointer does not invalidate this Manager's held connector copy. */
export function restoreHeldSelection(id: { path: string; entry: string; version: string }, root: string, deps: {
  selectedRoot: (root: string, set: string, mismatch: string) => string;
  withSetPin: (id: { path: string }, body: () => void, waitMs: number) => void;
  currentConfig: (id: { path: string; entry: string; version: string }) => string | undefined;
  writeSelection: (path: string, record: Selection) => void;
}): void {
  const { selectedRoot, withSetPin, currentConfig, writeSelection } = deps;
  const manifest = join(selectedRoot(root, id.path, "connector retention selection differs from this installation"), "extensions", "extensions.json");
  if (!lstatSync(manifest, { throwIfNoEntry: false })?.isFile()) throw new Error(`The retained connector manifest is missing: ${manifest}`);
  try {
    withSetPin(id, () => {
      const path = join(id.path, "selection.json");
      const existing = lstatSync(path, { throwIfNoEntry: false });
      if (existing && !existing.isSymbolicLink() && (!existing.isFile() || existing.nlink !== 1)) return;
      try { if (existing && currentConfig(id)) return; }
      catch { /* The held root is independent of the damaged pointer. */ }
      parseExtensionsManifestBytes(readFileSync(manifest), manifest);
      writeSelection(path, { v: 1, entry: id.entry, version: id.version, root });
    }, 0);
  } catch { /* A busy writer or an unwritable pointer does not stop a held copy from serving. */ }
}
