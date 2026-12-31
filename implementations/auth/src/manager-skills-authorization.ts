import {
  EpEnvelopeError, isIssuedCaller, issuedPermitsSubject, MANAGER_AGENT_SKILLS_SCOPE, MANAGER_SKILL_COMMANDS,
  parseActorLedgerSource, parseEpSubject, parseRemoteManagerEnvelope, spacePrefix,
  type IssuerSession, type IssuedSourceRef, type RemoteManagerSkillsAuthorizationRequest, type RemoteManagerSkillsAuthorizationResult,
} from "@cotal-ai/core";
import { findInteractiveActor } from "./ledger.js";
import { requireCurrentServeTimeManager, type ServeTimeManagerArgs } from "./manager-admin-authorization.js";

function parseSkillsAuthorization(raw: unknown): RemoteManagerSkillsAuthorizationRequest {
  const kind = "manager-skills-authorization";
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new EpEnvelopeError("bad-request", "Invalid skills authorization request.");
  const o = raw as Record<string, unknown>;
  const fields = ["v", "kind", "space", "actor", "instanceId", "managerLifecycleUid", "requestId", "registrationProof", "serveEpoch", "identities", "subject"];
  if (Object.keys(o).some((key) => !fields.includes(key)) || typeof o.serveEpoch !== "number" ||
      !Number.isSafeInteger(o.serveEpoch) || o.serveEpoch < 0 || typeof o.subject !== "string")
    throw new EpEnvelopeError("bad-request", "Invalid skills authorization request.");
  return { v: 1, kind, ...parseRemoteManagerEnvelope(o, kind, "skills authorization"), serveEpoch: o.serveEpoch, subject: o.subject };
}

export async function authorizeRemoteManagerSkills(args: ServeTimeManagerArgs & {
  request: unknown; dir: string; issued: IssuerSession["store"]; sourceIsLive: (source: IssuedSourceRef) => Promise<boolean>;
}): Promise<RemoteManagerSkillsAuthorizationResult> {
  const request = parseSkillsAuthorization(args.request);
  // Before anything is read or answered about the caller, as the other questions of a Manager.
  await requireCurrentServeTimeManager(args, request, "skills authorization");
  const reply = (authorized: boolean) => ({ ...request, owner: args.managerOwner, authorized });
  const parsed = parseEpSubject(request.subject);
  if (!request.subject.startsWith(`${spacePrefix(args.space)}.`) || !parsed || parsed.plane !== "request" || parsed.route !== "inst" ||
      parsed.instanceId !== request.instanceId || parsed.endpoint !== "manager" || parsed.caller.owner !== args.managerOwner ||
      !isIssuedCaller(parsed.caller) || !(MANAGER_SKILL_COMMANDS as readonly string[]).includes(parsed.command)) return reply(false);
  const caller = parsed.caller;
  const liveGrant = () => {
    const row = findInteractiveActor(args.dir, caller.owner, caller.actor);
    return row?.lifecycleUid === caller.uid && row.scope.includes(MANAGER_AGENT_SKILLS_SCOPE);
  };
  if (!liveGrant()) return reply(false);
  const { evidence } = await args.issued.resolve({ space: args.space, owner: caller.owner, actor: caller.actor, uid: caller.uid, generation: caller.generation }, args.sourceIsLive);
  const source = evidence.sources.length === 1 && evidence.sources[0]!.space === args.space ? parseActorLedgerSource(evidence.sources[0]!) : undefined;
  if (source?.owner !== caller.owner || source.actor !== caller.actor || source.lifecycleUid !== caller.uid ||
      !issuedPermitsSubject(evidence.permissions.publish, request.subject) || args.managerAssignment !== undefined) return reply(false);
  return reply(liveGrant());
}
