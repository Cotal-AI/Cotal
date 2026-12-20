/**
 * The MCP consent an interactive Claude Code seat hands its lane (SPEC 13.22). Only a Cotal launch
 * reads it: the launch's material file, which only the connector's `buildLaunch` writes, with the
 * control socket the same launch names. A join link (`COTAL_LINK`) or a hand configuration is off,
 * whatever its env holds.
 */
import { LAUNCH_MATERIAL_ENV, type McpConsent } from "@cotal-ai/core";
import { launchConsent } from "@cotal-ai/connector-core";

export function interactiveSeatConsent(env: NodeJS.ProcessEnv): McpConsent {
  const launched = Boolean(env[LAUNCH_MATERIAL_ENV]?.trim() && env.COTAL_CONTROL_SOCKET?.trim()) && !env.COTAL_LINK?.trim();
  return launched ? launchConsent(env) : "off";
}
