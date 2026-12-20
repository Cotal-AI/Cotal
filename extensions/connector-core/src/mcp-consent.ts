/**
 * Whether the computer's user lets Cloud run MCP servers here (SPEC 13.22). The Manager holds the
 * setting (`cotal host mcp allow` and `cotal host mcp deny`, off by default) and pins it into the
 * seat's launch env at each launch, after everything else, so neither a persona nor `spawn.env` can
 * set it (`spawn.env` cannot name a `COTAL_` key). A seat with no Manager, the setting off, or a
 * personal connect carries no consent.
 *
 * The consent is the computer's user's word, not an inference about who shares the account: a server
 * runs as this computer account, with what the account can reach, like the agent's own tools.
 */
import type { HostAccount } from "@cotal-ai/core";

/** The seat env key the Manager pins. Matches `MCP_CONSENT_ENV` in `@cotal-ai/workspace`. */
export const MCP_CONSENT_ENV = "COTAL_MCP_FROM_CLOUD";
/** The refusal and lock text when the seat carries no consent. */
export const MCP_CONSENT_OFF = "This computer does not allow MCP servers from Cloud; run `cotal host mcp allow` on it, then restart the agent";

/** `single-owner` when the seat's launch carries the consent, else `unknown`. Read once, at start:
 *  the Manager's value for this launch. */
export function hostAccount(env: NodeJS.ProcessEnv = process.env): HostAccount {
  return env[MCP_CONSENT_ENV] === "1" ? "single-owner" : "unknown";
}

/** Whether the account rule lets a change make a server runnable. */
export function mayRun(account: HostAccount): boolean {
  return account === "single-owner" || account === "isolated";
}
