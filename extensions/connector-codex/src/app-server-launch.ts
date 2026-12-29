import { closeSync, constants as fsConstants, openSync, rmSync, writeSync } from "node:fs";

/** Non-secret launch attribution variables a seat's shell needs for `cotal stop --self` and
 *  other CLI control commands that need to identify the calling seat. */
export const SEAT_ATTRIBUTION_ENV: ReadonlySet<string> = new Set([
  "COTAL_SPACE",
  "COTAL_MANAGER_INSTANCE",
  "COTAL_NAME",
  "COTAL_ID",
  "COTAL_LIFECYCLE_UID",
  "COTAL_ACCEPTED_TOKEN",
  "COTAL_HOME",
]);

/** Forward the seat's allow-listed environment while keeping private host variables out of Codex. */
export function codexChildEnv(source: NodeJS.ProcessEnv, home: string): Record<string, string> {
  const env: Record<string, string> = { CODEX_HOME: home };
  for (const [k, v] of Object.entries(source))
    if (v !== undefined && (!k.startsWith("COTAL_") || SEAT_ATTRIBUTION_ENV.has(k)) && k !== "CODEX_HOME") env[k] = v;
  return env;
}

/**
 * Write the capability token fail-closed.
 *
 * A plain write FOLLOWS a symlink. The agent's home sits under agent-writable workspace, so a
 * sibling (or this agent's own workspace-write command) can pre-plant `remote-token` as a link to
 * any path the operator can write: the next launch would then clobber that file AND deposit the
 * live bearer exactly where the planter chose. `prepareCodexHome` already refuses a symlink at
 * every managed DIRECTORY component for this same reason; the credential file needs the same
 * treatment.
 *
 * Unlink first (unlink does not follow), then create with O_EXCL|O_NOFOLLOW so a re-plant racing
 * that window fails the open instead of being followed. Any failure throws — a launch that cannot
 * privately hold its own credential must not start.
 */
export function writeTokenFile(path: string, token: string): void {
  rmSync(path, { force: true });
  const flags = fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW;
  let fd: number;
  try {
    fd = openSync(path, flags, 0o600);
  } catch (e) {
    throw new Error(`refusing to write the app-server token at ${path}: ${(e as Error).message}`);
  }
  try {
    writeSync(fd, token);
  } finally {
    closeSync(fd);
  }
}
