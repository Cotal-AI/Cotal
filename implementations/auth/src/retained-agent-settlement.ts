import { EpEnvelopeError, sameManagedGrantCustody, type ManagedGrantCustody, type RemoteRetainedAgentRefusalResult, type RemoteRetainedAgentValidationRequest, type RemoteRetainedAgentValidationResult } from "@cotal-ai/core";
import { validateRetainedManagedAgent } from "./continuity.js";
import { readAgentExchangeRow, SpawnerGrantRefusal } from "./ledger.js";
import {
  classifyRemoteRetainedAgentRefusal, completeRemoteRetainedAgentRefusal, completeRemoteRetainedAgentValidation, retainedAgentRefusalAuditLine,
  type ReadRetainedLifecycleHead,
} from "./retained-manager-validation.js";

type RetainedInput = Parameters<typeof validateRetainedManagedAgent>[0];
type RetainedTarget = RemoteRetainedAgentValidationRequest["target"];

/** Settles one authorized retained-agent validation. With a lifecycle-head reader, a confirmed typed refusal is
 *  logged once and returned before any token comparison. Otherwise the fixed host validation answers. */
export async function settleRetainedAgentValidation(
  deps: Pick<RetainedInput, "store" | "dir" | "space"> & {
    readLifecycleHead?: ReadRetainedLifecycleHead;
    readRootExpiry?: (target: RemoteRetainedAgentValidationRequest["target"]) => Promise<number | undefined>;
    log: (line: string) => void;
  },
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
  let authority: Awaited<ReturnType<typeof validateRetainedManagedAgent>>;
  try {
    authority = await validateRetainedManagedAgent({
      store: deps.store,
      dir: deps.dir,
      space: deps.space,
      owner: retained.target.owner,
      actor: retained.target.actor,
      actorToken: retained.actorToken,
      sentinelCreds: retained.sentinelCreds,
    });
  } catch (error) {
    if (!(error instanceof SpawnerGrantRefusal)) throw error;
    const refusal = completeRemoteRetainedAgentRefusal(retained, owner, "revoked");
    deps.log(retainedAgentRefusalAuditLine(refusal));
    return refusal;
  }
  const answer = completeRemoteRetainedAgentValidation(retained, owner, authority);
  if (retained.includeRootExpiresAt !== true) return answer;
  const rootExpiresAt = await retainedRootExpiry(deps.dir, retained, "remote-manager", deps.readRootExpiry);
  return rootExpiresAt === undefined ? answer : { ...answer, authority: { ...authority, rootExpiresAt } };
}

export async function retainedRootExpiry(
  dir: string,
  request: { target: RetainedTarget; actorToken: string; instanceId: string },
  kind: Exclude<ManagedGrantCustody["kind"], "foreground">,
  read?: (target: RetainedTarget) => Promise<number | undefined>,
): Promise<number | undefined> {
  const { owner, actor, lifecycleUid } = request.target;
  const checkCustody = () => {
    const row = readAgentExchangeRow(dir, owner, actor, request.actorToken);
    if (row?.lifecycleUid !== lifecycleUid || !row.custody || !sameManagedGrantCustody(row.custody, { kind, instanceId: request.instanceId }))
      throw new EpEnvelopeError("permission-denied", "the Manager does not hold this retained agent", undefined, "not-executed");
  };
  checkCustody();
  let expiry: number | undefined;
  try { expiry = await read?.(request.target); }
  catch { throw new EpEnvelopeError("unavailable", "the retained agent's credential expiry could not be read", undefined, "not-executed"); }
  checkCustody();
  return expiry;
}
