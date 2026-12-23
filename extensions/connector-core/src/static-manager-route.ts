import { BASELINE_LIFECYCLE_ENDPOINT, EpEnvelopeError, isBaselineSelfLifecycleCommand, type EpVerbTarget } from "@cotal-ai/core";
import type { AgentConfig } from "./config.js";

/** Resolve a static seat's six pinned self commands, refusing a conflicting explicit selection. */
export function staticSelfManagerInstance(
  config: AgentConfig,
  endpoint: string,
  command: string,
  target: EpVerbTarget | undefined,
  requested: string | undefined,
): string | undefined {
  const launcher = config.creds !== undefined && config.staticManagerInstancePinned === true
    && endpoint === BASELINE_LIFECYCLE_ENDPOINT && target?.mode === "self"
    && isBaselineSelfLifecycleCommand(command)
    ? config.managerInstanceId
    : undefined;
  if (launcher === undefined) return requested;
  if (requested !== undefined && requested !== launcher)
    throw new EpEnvelopeError("failed-precondition", `instance ${requested} conflicts with this static seat's launching Manager ${launcher}`, undefined, "not-executed");
  return launcher;
}
