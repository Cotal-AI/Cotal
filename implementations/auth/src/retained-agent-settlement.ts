import { EpEnvelopeError, sameManagedGrantCustody, type ManagedGrantCustody, type RemoteRetainedAgentRefusalResult, type RemoteRetainedAgentValidationRequest, type RemoteRetainedAgentValidationResult } from "@cotal-ai/core";
import { validateRetainedManagedAgent } from "./continuity.js";
import { readAgentExchangeRow } from "./ledger.js";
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
  const input = {
    store: deps.store,
    dir: deps.dir,
    space: deps.space,
    owner: retained.target.owner,
    actor: retained.target.actor,
    lifecycleUid: retained.target.lifecycleUid,
    actorToken: retained.actorToken,
    sentinelCreds: retained.sentinelCreds,
  };
  const authority = await validateRetainedManagedAgent(input);
  if (!deps.readRootExpiry && retained.includeRootExpiresAt !== true)
    return completeRemoteRetainedAgentValidation(retained, owner, authority);
  let rootExpiresAt: number | undefined;
  if (retained.includeRootExpiresAt === true) rootExpiresAt = await retainedRootExpiry(deps.dir, retained, "remote-manager", deps.readRootExpiry);
  else await checkRetainedRootExpiry(retained.target, deps.readRootExpiry);
  const current = await validateRetainedManagedAgent(input);
  const verified = completeRemoteRetainedAgentValidation(retained, owner, current);
  return rootExpiresAt !== undefined
    ? { ...verified, authority: { ...current, rootExpiresAt } }
    : verified;
}

/** Ordinary validation checks for a known expiry without requiring sleep custody or disclosing the deadline. */
export async function checkRetainedRootExpiry(target: RetainedTarget, read?: (target: RetainedTarget) => Promise<number | undefined>): Promise<void> {
  let expiry: number | undefined;
  try { expiry = await read?.(target); }
  catch (error) {
    if (error instanceof EpEnvelopeError && (error.code === "expired" || error.code === "permission-denied" || error.code === "unavailable"))
      throw new EpEnvelopeError(error.code, error.message, undefined, "not-executed");
  }
  assertRetainedRootLive(expiry);
}

function assertRetainedRootLive(expiry: number | undefined): void {
  if (expiry !== undefined && expiry <= Date.now())
    throw new EpEnvelopeError("expired", "the retained agent grant expired", undefined, "not-executed");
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
  catch (error) {
    if (error instanceof EpEnvelopeError && (error.code === "expired" || error.code === "permission-denied"))
      throw new EpEnvelopeError(error.code, error.message, undefined, "not-executed");
    throw new EpEnvelopeError("unavailable", "the retained agent's credential expiry could not be read", undefined, "not-executed");
  }
  checkCustody();
  assertRetainedRootLive(expiry);
  return expiry;
}
