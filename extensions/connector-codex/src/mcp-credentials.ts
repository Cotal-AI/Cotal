/**
 * The seat's MCP sign-in tokens last one lifecycle. A Manager-started seat runs Codex with
 * `mcp_oauth_credentials_store = "file"` (a launch override, never a write to config.toml), so
 * Codex keeps MCP OAuth tokens in `<CODEX_HOME>/.credentials.json` (codex-cli 0.173.0, rmcp-client
 * `oauth.rs` `FALLBACK_FILENAME`) instead of the OS keyring every Codex home of the OS user reads.
 * The seat home is keyed by space and name only (`namedSeatHomeDir`), so a later seat of the same
 * name opens it too. A marker beside the tokens names the lifecycle that may use them: at start, a
 * marker that is missing, unreadable or names another lifecycle has the tokens deleted before
 * Codex starts, or the seat refuses to start when they cannot be deleted. The host's clean exit
 * deletes them as well.
 */
import { lstatSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { writeSecretFileAtomic } from "@cotal-ai/core";

/** Codex's file store of MCP OAuth tokens, inside its home. */
export const MCP_CREDENTIALS_FILE = ".credentials.json";
/** The marker naming the lifecycle the tokens belong to. */
export const MCP_CREDENTIALS_MARKER = ".cotal-mcp-credentials-lifecycle";
/** The launch override that makes Codex keep MCP tokens in its own home. */
export const MCP_FILE_STORE_OVERRIDE: readonly [string, string] = ["mcp_oauth_credentials_store", '"file"'];

/** The marker's lifecycle, or undefined when it is missing, not a regular file, or unreadable. */
function markedLifecycle(path: string): string | undefined {
  try {
    if (!lstatSync(path).isFile()) return undefined;
    const value = readFileSync(path, "utf8").trim();
    return /^[A-Za-z0-9_-]{1,128}$/.test(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Remove the token file. False when it could not be removed. */
export function dropMcpCredentials(codexHome: string): boolean {
  try {
    rmSync(join(codexHome, MCP_CREDENTIALS_FILE), { force: true });
    return true;
  } catch {
    return false;
  }
}

/** Remove a token this lifecycle may not use, or refuse to start: Codex runs with the file store,
 *  so it would load any token left in the seat home. */
function removeForeign(codexHome: string): void {
  if (!dropMcpCredentials(codexHome))
    throw new Error(`cannot remove ${join(codexHome, MCP_CREDENTIALS_FILE)} left by another seat; refusing to start Codex`);
}

/** Run before Codex starts: keep the tokens only for the lifecycle the marker names, then mark
 *  this lifecycle. Throws, so the seat does not start, when a token this lifecycle may not use
 *  cannot be removed. Answers whether the seat may offer MCP sign-in: false when there is no
 *  lifecycle to bind tokens to, or the marker could not be written after the old token was gone. */
export function claimMcpCredentials(codexHome: string, lifecycleUid: string | undefined, log: (m: string) => void): boolean {
  const marker = join(codexHome, MCP_CREDENTIALS_MARKER);
  if (!lifecycleUid) {
    removeForeign(codexHome);
    return false;
  }
  if (markedLifecycle(marker) !== lifecycleUid) removeForeign(codexHome);
  try {
    writeSecretFileAtomic(marker, `${lifecycleUid}\n`);
    return true;
  } catch (e) {
    // No token is left, so the seat may start; it starts no sign-in it could not bind to itself.
    log(`could not mark the MCP sign-in owner: ${(e as Error).message}; MCP sign-in is off for this seat`);
    return false;
  }
}
