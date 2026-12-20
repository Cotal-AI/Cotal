/**
 * Whether the computer's user lets Cloud run MCP servers here (SPEC 13.22). The Manager holds the
 * setting (`cotal host mcp allow` and `cotal host mcp deny`, off by default) and pins it into the
 * seat's launch env at each launch, after everything else, so neither a persona nor `spawn.env` can
 * set it (`spawn.env` cannot name a `COTAL_` key). A launch with no Manager pins it off.
 *
 * Only a seat Cotal launched reads it, from the env of its own launch, and hands the value to its
 * MCP lane. A person's own or linked connect is always off, whatever its env holds: a seat's shell
 * passes its env on to whatever it starts.
 *
 * The consent is the computer's user's word: a server runs as this computer account, with what the
 * account can reach, like the agent's own tools.
 */
import type { McpConsent } from "@cotal-ai/core";
import { readMaterial } from "./session-env.js";

/** The seat env key the Manager pins. Matches `MCP_CONSENT_ENV` in `@cotal-ai/workspace`. */
export const MCP_CONSENT_ENV = "COTAL_MCP_FROM_CLOUD";
/** The refusal and lock text when the seat carries no consent. */
export const MCP_CONSENT_OFF = "This computer does not allow MCP servers from Cloud; run `cotal host mcp allow` on it, then restart the agent";

/** The consent a launched seat's own launch env carries: `allowed` only for the value `1`. */
export function launchConsent(env: NodeJS.ProcessEnv): McpConsent {
  return env[MCP_CONSENT_ENV] === "1" ? "allowed" : "off";
}

/** The consent of a seat whose launch is proven by its parsed launch material: read only when the
 *  material file parsed and the seat's control key came from it, and no join link is set. A pointer
 *  that does not parse, or a key from the environment, is a hand configuration: off. Call it before
 *  the material is scrubbed. */
export function materialConsent(env: NodeJS.ProcessEnv): McpConsent {
  if (env.COTAL_LINK?.trim()) return "off";
  let material;
  try { material = readMaterial(env); } catch { return "off"; }
  const key = material?.controlKey;
  if (typeof key !== "string" || key === "" || !env.COTAL_CONTROL_SOCKET?.trim()) return "off";
  return launchConsent(env);
}
