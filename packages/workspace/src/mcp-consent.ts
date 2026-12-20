/**
 * The computer's consent to MCP servers from Cloud (SPEC 13.22): one setting in the daemon's state,
 * off by default. The computer's user turns it on with `cotal host mcp allow` and off with
 * `cotal host mcp deny`. The Manager reads it at each seat launch and pins it into the seat's env as
 * {@link MCP_CONSENT_ENV}, a `COTAL_` key a persona's `spawn.env` cannot set. A change applies to seats
 * launched after it.
 *
 * The consent says the computer's user lets Cloud run MCP servers here. A server runs as this
 * computer account, with what the account can reach, like the agent's own tools. Cotal gives no
 * isolation within the account.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { mkSecretDir, writeSecretFileAtomic } from "@cotal-ai/core";
import { homeCotalDir } from "./cotal-home.js";

/** The seat env key that carries the consent the Manager read at launch. */
export const MCP_CONSENT_ENV = "COTAL_MCP_FROM_CLOUD";
const FILE = "mcp-from-cloud.json";

/** The consent file under the daemon's state in `home`. */
export function mcpConsentPath(home: string = homeCotalDir()): string {
  return join(home, "daemon", FILE);
}

/** Whether this computer allows MCP servers from Cloud. Missing, unreadable or malformed reads off. */
export function mcpConsent(home: string = homeCotalDir()): boolean {
  try {
    const parsed = JSON.parse(readFileSync(mcpConsentPath(home), "utf8")) as { v?: unknown; allow?: unknown };
    return parsed?.v === 1 && parsed.allow === true;
  } catch {
    return false;
  }
}

/** Turn the consent on or off. The file is owner-only, in the daemon's private state. */
export function setMcpConsent(allow: boolean, home: string = homeCotalDir()): void {
  mkSecretDir(join(home, "daemon"));
  writeSecretFileAtomic(mcpConsentPath(home), `${JSON.stringify({ v: 1, allow })}\n`);
}

/** The seat env the Manager adds at launch: the consent as it reads now. */
export function mcpConsentEnv(home: string = homeCotalDir()): Record<string, string> {
  return consentPin(mcpConsent(home));
}

/** The seat env for one consent value. */
export function consentPin(allowed: boolean): Record<string, string> {
  return { [MCP_CONSENT_ENV]: allowed ? "1" : "0" };
}

/** One consent decision for one launch: read the setting once, at final materialization, and give
 *  the same value to the launch options (which decide the launch copy of saved servers) and to the
 *  seat env pin, so the two can never disagree. */
export function decideLaunchConsent<T extends { mcpFromCloud?: boolean }>(opts: T, home: string = homeCotalDir()): { opts: T; env: Record<string, string> } {
  const allowed = mcpConsent(home);
  return { opts: { ...opts, mcpFromCloud: allowed }, env: consentPin(allowed) };
}

/** A launch with no Manager: the seat env with the consent set off, so a value inherited from the
 *  launching shell never reaches the seat. */
export function withoutMcpConsent(env: Record<string, string> | undefined): Record<string, string> {
  return { ...env, [MCP_CONSENT_ENV]: "0" };
}
