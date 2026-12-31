/** The session a Claude Code launch named before its program started, kept for that one launch.
 *
 *  The Claude Code connector chooses its host session id itself and writes it to the launch's
 *  session-state file while it builds the launch. The Manager reads that file once, after the build
 *  and before the program starts, so the id is the Manager's own observation of the launch it made,
 *  not a later reading of a file any process of the account can rewrite. Other connectors let their
 *  host choose, and the Manager reads no pin for them. A Claude Code launch whose pin cannot be read
 *  then has none, and the seat is never armed: no later file value stands in for it. */
import { readFileSync } from "node:fs";
import type { ControlEndpoint, LaunchSpec } from "@cotal-ai/core";

/** Keyed by the launch's own control endpoint, which every later proof and refusal for that launch
 *  goes through, so a pin never outlives or crosses its launch. */
const pins = new WeakMap<ControlEndpoint, string>();

/** Whether the Manager holds this connector's seats to a launch pin. Keyed on the connector's own
 *  declared name, as the Pi upgrade bridge is. */
export function pinsSession(connector: string): boolean {
  return connector === "claude";
}

/** Read the pin of a launch about to start. Call before the program runs, for a connector that
 *  {@link pinsSession}. */
export function recordLaunchPin(spec: LaunchSpec): void {
  if (!spec.sessionStatePath || !spec.control) return;
  let state: { version?: unknown; sessionId?: unknown };
  try {
    state = JSON.parse(readFileSync(spec.sessionStatePath, "utf8")) as typeof state;
  } catch {
    return;
  }
  if (state.version === 1 && typeof state.sessionId === "string" && state.sessionId.trim()) pins.set(spec.control, state.sessionId);
}

/** The session the launch behind `control` named before it started, or undefined when it named none. */
export function launchPinOf(control: ControlEndpoint | undefined): string | undefined {
  return control === undefined ? undefined : pins.get(control);
}
