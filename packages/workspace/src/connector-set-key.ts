import { createHash } from "node:crypto";

export function retentionEntryKey(logicalEntry: string): string {
  // pnpm dlx unpacks into `<cache>/pnpm/dlx/<pkg-hash>/<instance-id>/node_modules/...` and replaces
  // `<instance-id>` whenever its dlx cache refreshes. Keying across that transient segment keeps
  // seeded built-ins and added extensions visible across refreshes instead of leaking a new set tree.
  return logicalEntry.replace(/([/\\]pnpm[/\\]dlx[/\\][^/\\]+[/\\])[^/\\]+(?=[/\\]node_modules[/\\])/, "$1*");
}
export const retentionKey = (entry: string) => createHash("sha256").update(retentionEntryKey(entry)).digest("hex");
export const windowsRetentionKey = (entry: string) => retentionKey(entry).slice(0, 24);

/** The folder name under `installs/` that holds the connector sets of a process started on `logicalEntry`: a digest of
 *  that entry with a pnpm dlx instance segment made stable, shortened on Windows. This is the single source of the key;
 *  a caller that needs the folder a seed writes computes it here. */
export function connectorSetKey(logicalEntry: string): string {
  const entry = retentionEntryKey(logicalEntry);
  return process.platform === "win32" ? windowsRetentionKey(entry) : retentionKey(entry);
}
