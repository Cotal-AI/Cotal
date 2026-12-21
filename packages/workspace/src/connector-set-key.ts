import { createHash } from "node:crypto";

export function retentionEntryKey(logicalEntry: string): string {
  logicalEntry = legacyRetentionEntryKey(logicalEntry);
  const stable = (pattern: RegExp, replacement: string) => logicalEntry = logicalEntry.replace(pattern, replacement);
  stable(/([/\\]\.pnpm[/\\]cotal-ai@)[^/\\]+(?=[/\\]node_modules[/\\]cotal-ai[/\\])/, "$1*");
  stable(/([/\\]store[/\\]v11[/\\]links[/\\]@[/\\]cotal-ai[/\\])[^/\\]+[/\\][a-f0-9]{64}(?=[/\\]node_modules[/\\]cotal-ai[/\\])/i, "$1*/*");
  stable(/([/\\]_npx[/\\])[^/\\]+(?=[/\\]node_modules[/\\]cotal-ai[/\\])/, "$1*");
  stable(/([/\\]\.nvm[/\\]versions[/\\]node[/\\])[^/\\]+(?=[/\\]lib[/\\]node_modules[/\\]cotal-ai[/\\])/, "$1*");
  stable(/([/\\]fnm[/\\]node-versions[/\\])[^/\\]+(?=[/\\]installation[/\\]lib[/\\]node_modules[/\\]cotal-ai[/\\])/, "$1*");
  stable(/([/\\]\.asdf[/\\]installs[/\\]nodejs[/\\])[^/\\]+(?=[/\\]lib[/\\]node_modules[/\\]cotal-ai[/\\])/, "$1*");
  return logicalEntry;
}

/** The key spelling written before installer version segments were made stable. */
export function legacyRetentionEntryKey(logicalEntry: string): string {
  return logicalEntry.replace(/([/\\]pnpm[/\\]dlx[/\\][^/\\]+[/\\])[^/\\]+(?=[/\\]node_modules[/\\])/, "$1*");
}
export const retentionKey = (entry: string) => createHash("sha256").update(retentionEntryKey(entry)).digest("hex");
export const windowsRetentionKey = (entry: string) => retentionKey(entry).slice(0, 24);

/** The folder name under `installs/` that holds the connector sets of a process started on `logicalEntry`: a digest of
 *  that entry with known installer version and cache segments made stable, shortened on Windows. This is the single source of the key;
 *  a caller that needs the folder a seed writes computes it here. */
export function connectorSetKey(logicalEntry: string): string {
  const entry = retentionEntryKey(logicalEntry);
  return process.platform === "win32" ? windowsRetentionKey(entry) : retentionKey(entry);
}
