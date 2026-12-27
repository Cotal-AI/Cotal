import { BASELINE_LIFECYCLE_ENDPOINT, EpEnvelopeError, EP_UNANSWERED, isBaselineSelfLifecycleCommand, unansweredRequest, type EpAttributedReply, type EpVerbTarget } from "@cotal-ai/core";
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

type StaticRouteOptions = {
  target?: EpVerbTarget;
  deadlineMs?: number;
  follow?: boolean;
  signal?: AbortSignal;
  instanceId?: string;
  classInstanceId?: string;
};

/** Route one generic endpoint call and give pinned static silence its launch-instance verdict. */
export async function invokeWithStaticManagerRoute(
  config: AgentConfig,
  invoke: (opts: StaticRouteOptions) => Promise<EpAttributedReply>,
  endpoint: string,
  command: string,
  opts: StaticRouteOptions,
): Promise<EpAttributedReply> {
  const instanceId = staticSelfManagerInstance(config, endpoint, command, opts.target, opts.instanceId);
  const pinned = config.creds !== undefined && config.staticManagerInstancePinned === true &&
    endpoint === BASELINE_LIFECYCLE_ENDPOINT && opts.target?.mode === "self" &&
    isBaselineSelfLifecycleCommand(command) && instanceId === config.managerInstanceId;
  try {
    return await invoke({ ...opts, ...(instanceId !== undefined ? { instanceId } : {}) });
  } catch (error) {
    if (pinned && error instanceof EpEnvelopeError && unansweredRequest(error)) {
      const discoveryUnanswered = error.details?.some((d) => d.kind === EP_UNANSWERED && d.command === "describe");
      throw new EpEnvelopeError("unavailable", `TARGET_UNAVAILABLE: manager instance ${instanceId} did not answer ${endpoint}.${command}`,
        error.details, discoveryUnanswered ? "not-executed" : error.outcome);
    }
    throw error;
  }
}
