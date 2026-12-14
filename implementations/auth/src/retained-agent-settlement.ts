import type { RemoteRetainedAgentRefusalResult, RemoteRetainedAgentValidationRequest, RemoteRetainedAgentValidationResult } from "@cotal-ai/core";
import { validateRetainedManagedAgent } from "./continuity.js";
import {
  classifyRemoteRetainedAgentRefusal, completeRemoteRetainedAgentRefusal, completeRemoteRetainedAgentValidation, retainedAgentRefusalAuditLine,
  type ReadRetainedLifecycleHead,
} from "./retained-manager-validation.js";

type RetainedInput = Parameters<typeof validateRetainedManagedAgent>[0];

/** Settles one authorized retained-agent validation. With a lifecycle-head reader, a confirmed typed refusal is
 *  logged once and returned before any token comparison. Otherwise the fixed host validation answers. */
export async function settleRetainedAgentValidation(
  deps: Pick<RetainedInput, "store" | "dir" | "space"> & { readLifecycleHead?: ReadRetainedLifecycleHead; log: (line: string) => void },
  retained: RemoteRetainedAgentValidationRequest,
  owner: string,
): Promise<RemoteRetainedAgentValidationResult | RemoteRetainedAgentRefusalResult> {
  if (deps.readLifecycleHead !== undefined) {
    const refusalReason = await classifyRemoteRetainedAgentRefusal(deps.dir, retained.target, deps.readLifecycleHead);
    if (refusalReason !== undefined) {
      const refusal = completeRemoteRetainedAgentRefusal(retained, owner, refusalReason);
      deps.log(retainedAgentRefusalAuditLine(refusal));
      return refusal;
    }
  }
  const authority = await validateRetainedManagedAgent({
    store: deps.store,
    dir: deps.dir,
    space: deps.space,
    owner: retained.target.owner,
    actor: retained.target.actor,
    actorToken: retained.actorToken,
    sentinelCreds: retained.sentinelCreds,
  });
  return completeRemoteRetainedAgentValidation(retained, owner, authority);
}
