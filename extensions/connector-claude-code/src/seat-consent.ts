/**
 * The MCP consent an interactive Claude Code seat hands its lane (SPEC 13.22). Only a Cotal launch
 * reads it: the launch's material as parsed, carrying the control key, which only the connector's
 * `buildLaunch` writes. A join link (`COTAL_LINK`), a hand configuration or a pointer that does not
 * parse is off, whatever its env holds.
 */
import type { McpConsent } from "@cotal-ai/core";
import { materialConsent } from "@cotal-ai/connector-core";

export function interactiveSeatConsent(env: NodeJS.ProcessEnv): McpConsent {
  return materialConsent(env);
}
