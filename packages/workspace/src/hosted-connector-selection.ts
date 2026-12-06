import { lstatSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseExtensionsManifestBytes } from "./extensions.js";
import type { Selection } from "./connector-selection-record.js";
import { executionIdentity } from "./execution-identity.js";

export let hostedConnectorExecution: { version: string; execution: NonNullable<ReturnType<typeof executionIdentity>> } | undefined;

/** Use the verified bootstrap release for the lifetime of a POSIX hosted Manager. */
export function bindHostedConnectorVersion(expected: string): void {
  if (process.platform !== "linux" && process.platform !== "darwin") return;
  const execution = executionIdentity();
  if (!execution) return;
  const loaded = Object.getOwnPropertyDescriptor(globalThis, Symbol.for("cotal.execution.loaded.version"));
  // Retained launchers have a verified private entry but do not go through the public bootstrap.
  let version: unknown;
  if (loaded?.writable === false && loaded.configurable === false) version = loaded.value;
  else if (execution.hostedManagerHome && execution.loadedEntry !== execution.logicalEntry) {
    version = JSON.parse(readFileSync(join(dirname(dirname(execution.loadedEntry)), "package.json"), "utf8")).version;
  }
  if (version === expected) hostedConnectorExecution ??= { version: expected, execution };
}

type ConnectorSet = { path: string; entry: string; version: string };

/** Restore only the held release's selection. The installation's current pointer stays untouched. */
export function restoreHostedSelection(id: ConnectorSet, root: string, deps: {
  selectedRoot: (root: string, set: string, mismatch: string) => string;
  withSetPin: (id: { path: string }, body: () => boolean, waitMs: number) => boolean;
  currentConfig: (id: ConnectorSet) => string | undefined;
  writeSelection: (path: string, record: Selection) => void;
}): void {
  const { selectedRoot, withSetPin, currentConfig, writeSelection } = deps;
  const path = join(id.path, "selection.json");
  const hasSelection = (): boolean => {
    try { return !!lstatSync(path, { throwIfNoEntry: false }) && currentConfig(id) !== undefined; }
    catch { return false; }
  };
  if (hasSelection()) return;
  const manifest = join(selectedRoot(root, id.path, "connector retention selection differs from this installation"), "extensions", "extensions.json");
  if (!lstatSync(manifest, { throwIfNoEntry: false })?.isFile()) throw new Error(`The retained connector manifest is missing: ${manifest}`);
  let restored: boolean;
  try {
    restored = withSetPin(id, () => {
      const existing = lstatSync(path, { throwIfNoEntry: false });
      if (existing && !existing.isSymbolicLink() && (!existing.isFile() || existing.nlink !== 1)) return false;
      if (hasSelection()) return false;
      parseExtensionsManifestBytes(readFileSync(manifest), manifest);
      writeSelection(path, { v: 1, entry: id.entry, version: id.version, root });
      return true;
    }, 0);
  } catch { return; /* Contention or an unwritable pointer does not stop a held copy from serving. */ }
  if (restored) console.error("restored the connector selection for the release this Manager runs");
}
