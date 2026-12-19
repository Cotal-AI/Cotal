import {
  canonicalJson, channelCeiling, chatSubjectPrefix, EpEnvelopeError, issuedPermitsSubject, parseActorLedgerSource, presenceKeySubject,
  type IssuedCaller, type IssuedEvidence, type IssuedSubjectPermissions,
} from "@cotal-ai/core";
import { findActorUnified } from "./ledger.js";

export interface RunChannelReadSnapshot {
  ceiling: IssuedSubjectPermissions;
  assertCurrent: () => Promise<void>;
}

/** An actor-ledger issuance on the run-start rail without an agent's own presence row is the
 *  user-auth manager-caller view. Agent-leaf listings cannot publish an issued run-start. */
export async function snapshotRunChannelRead(
  dir: string, space: string, evidence: IssuedEvidence, caller: IssuedCaller,
  resolveRouting: (space: string) => Promise<{ enabled: boolean }>,
): Promise<RunChannelReadSnapshot | undefined> {
  const [source] = evidence.sources;
  if (evidence.sources.length !== 1 || source?.space !== space) return undefined;
  const actor = parseActorLedgerSource(source);
  if (!actor || actor.owner !== caller.owner || actor.actor !== caller.actor || actor.lifecycleUid !== caller.uid) return undefined;
  if (issuedPermitsSubject(evidence.permissions.publish, presenceKeySubject(space, caller.owner, caller.actor))) return undefined;

  const readGrant = () => {
    const row = findActorUnified(dir, caller.owner, caller.actor);
    return row?.lifecycleUid === caller.uid ? row.allowSubscribe : undefined;
  };
  const { enabled } = await resolveRouting(space);
  const grant = readGrant();
  const grantImage = canonicalJson(grant ?? null);
  const { subscribe: issued } = evidence.permissions;
  const projected = channelCeiling(space, caller, grant ?? [], [], enabled).subscribe;
  const chatPrefix = chatSubjectPrefix(space);
  const isChat = (subject: string) => subject.startsWith(chatPrefix);
  const [chatRoot, chatSpace, chatPlane] = chatPrefix.split(".");
  const canReachChat = (pattern: string) => {
    const [root, spaceToken, plane] = pattern.split(".");
    const matches = (entry: string | undefined, token: string) => entry === "*" || entry === token;
    return root === ">" || (matches(root, chatRoot) && (spaceToken === ">" ||
      (matches(spaceToken, chatSpace) && (plane === ">" || matches(plane, chatPlane)))));
  };
  const patterns = [
    ...(issued.allow.mode === "patterns" ? issued.allow.patterns.filter(subject => !canReachChat(subject)) : []),
    ...(projected.allow.mode === "patterns" ? projected.allow.patterns.filter(isChat) : []),
  ];
  const ceiling: IssuedSubjectPermissions = {
    publish: evidence.permissions.publish,
    subscribe: {
      allow: issued.allow.mode === "none" || patterns.length === 0 ? { mode: "none" } : { mode: "patterns", patterns },
      deny: [...new Set([...issued.deny, ...projected.deny.filter(isChat)])],
    },
  };
  return {
    ceiling,
    assertCurrent: async () => {
      if ((await resolveRouting(space)).enabled !== enabled || canonicalJson(readGrant() ?? null) !== grantImage)
        throw new EpEnvelopeError("permission-denied", "the starter's channel read grant changed before run admission");
    },
  };
}
