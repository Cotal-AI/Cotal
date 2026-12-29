import { EpEnvelopeError, capabilityWithin, isDerivedOwner, patternInAllow } from "@cotal-ai/core";
import { chatSessionAliasPresent, readChatSessionRow } from "./chat-session-row.js";
import { assertGrantRowAsRead, type ActorRow, type ManagedGrantTransaction } from "./ledger.js";
import { captureGrantOccurrence } from "./managed-parent-admission.js";
import { readRevocationTombstone } from "./managed-revocations.js";
import type { StartEntry } from "./spawner-chain.js";
import { grantCovers, readLiveRightsLedger, type LiveRight, type LiveRightsGrant, type LiveRightsTarget } from "./live-rights-records.js";

/** Produced by the service's authentication boundary, never decoded from an edit body. */
export interface LiveRightsPerson {
  kind: "person";
  owner: string;
  actor: string;
  lifecycleUid: string;
}

export interface LiveRightsPolicy {
  pluginChannelsEnabled: boolean;
  /** Confirmed that no active connection for the lifecycle can bypass channel mediation. */
  mediatedChannels?: boolean;
  /** The governing channel policy after applying direct and inherited forbids. */
  permits(target: LiveRightsTarget, startChain: readonly StartEntry[], right: LiveRight, subject: "recipient" | "person"): boolean;
  /** Current authority for exact principals, including starters with a row still present. */
  isCurrent(target: LiveRightsTarget): boolean;
  /** Current membership or governance for a person and recipient. */
  governs(person: LiveRightsPerson, target: LiveRightsTarget): boolean;
}

export interface LiveRightsAuthority {
  dir: string;
  space: string;
  /** Read the exact current active lifecycle and channel policy from the trusted space authority. */
  observe(target: LiveRightsTarget): Promise<LiveRightsPolicy | "ended">;
}

type Read = ManagedGrantTransaction["read"];
type GrantLists = Pick<ActorRow, "allowSubscribe" | "allowPublish" | "scope">;

interface TargetRow {
  base: GrantLists;
  startChain: readonly StartEntry[];
  occurrence: string;
  managed?: ActorRow;
  chatParentUid?: string;
  expiresAt?: number;
}

export const liveDenied = (message: string): EpEnvelopeError => new EpEnvelopeError("permission-denied", message, undefined, "not-executed");
export const liveUnavailable = (): EpEnvelopeError => new EpEnvelopeError("unavailable", "The current live rights could not be verified.", undefined, "not-executed");

export function livePolicyPermits(policy: LiveRightsPolicy, target: LiveRightsTarget, startChain: readonly StartEntry[], right: LiveRight, subject: "recipient" | "person"): boolean {
  const allowed = policy.permits(target, startChain, right, subject);
  if (typeof allowed !== "boolean") throw liveUnavailable();
  return allowed;
}

export function livePolicyCurrent(policy: LiveRightsPolicy, target: LiveRightsTarget): boolean {
  const current = policy.isCurrent(target);
  if (typeof current !== "boolean") throw liveUnavailable();
  return current;
}

function parseActor(row: ReturnType<Read>): ReturnType<Read> {
  if (row) assertGrantRowAsRead(row);
  return row;
}

export function readLiveTarget(dir: string, read: Read, target: LiveRightsTarget, now: number): TargetRow {
  const { owner, actor, lifecycleUid } = target;
  const row = parseActor(read(owner, actor));
  if (!row) {
    const stored = chatSessionAliasPresent(dir, owner, actor) ? readChatSessionRow(dir, owner, actor) : undefined;
    if (stored?.form !== "row" || stored.row.state !== "active" || stored.row.lifecycleUid !== lifecycleUid || stored.row.expiresAt <= now)
      throw liveDenied("The target lifecycle has ended or is not current.");
    return { base: stored.row, startChain: [{ kind: "person", id: owner }], occurrence: stored.row.holderHash,
      chatParentUid: stored.row.parentPin.lifecycleUid, expiresAt: stored.row.expiresAt };
  }
  if (row.kind !== "managed-agent" || row.lifecycleUid !== lifecycleUid || readRevocationTombstone(dir, owner, actor, lifecycleUid))
    throw liveDenied("The target is not a current managed lifecycle.");
  if (!row.startChain) throw liveUnavailable();
  const occurrence = captureGrantOccurrence(dir, { owner, actor, uid: lifecycleUid });
  if (!occurrence) throw liveUnavailable();
  return { base: row, managed: row, startChain: row.startChain, occurrence: occurrence.grantOccurrence };
}

export function holdsLiveRight(row: GrantLists, right: LiveRight, pluginChannelsEnabled: boolean): boolean {
  if (right.kind === "capability") return capabilityWithin(row.scope, right.capability);
  return patternInAllow(right.action === "read" ? row.allowSubscribe : row.allowPublish, right.channel, pluginChannelsEnabled);
}

type Starter = { target: LiveRightsTarget; row: NonNullable<ReturnType<Read>>; occurrence: string };

function verifiedStarters(dir: string, read: Read, target: LiveRightsTarget, row: TargetRow): Starter[] | undefined {
  if (!row.managed) return [];
  const starters: Starter[] = [];
  const visited = new Set([target.lifecycleUid]);
  let child = row.managed;
  while (child.parent !== undefined) {
    const edge = child.originalDelegation;
    if (!edge) return undefined;
    const pin = edge.parent;
    if (edge.space !== target.space || visited.has(pin.lifecycleUid)) throw liveUnavailable();
    visited.add(pin.lifecycleUid);
    const starter = parseActor(read(pin.owner, pin.actor));
    const occurrence = captureGrantOccurrence(dir, { owner: pin.owner, actor: pin.actor, uid: pin.lifecycleUid });
    if (!starter || starter.lifecycleUid !== pin.lifecycleUid || occurrence?.grantOccurrence !== pin.grantOccurrence) return undefined;
    if (starter.kind === "managed-agent" && readRevocationTombstone(dir, starter.owner, starter.actor, pin.lifecycleUid)) return undefined;
    const recorded = row.startChain[starters.length];
    const id = starter.kind === "interactive" ? starter.owner : starter.agentUid;
    if (!recorded || recorded.id !== id || recorded.kind !== (starter.kind === "interactive" ? "person" : "agent")) return undefined;
    starters.push({ target: { space: target.space, owner: starter.owner, actor: starter.actor, lifecycleUid: pin.lifecycleUid },
      row: starter, occurrence: occurrence.grantOccurrence });
    child = starter;
  }
  return starters.length === row.startChain.length ? starters.reverse() : undefined;
}

function ownerHolds(read: Read, target: LiveRightsTarget, policy: LiveRightsPolicy, right: LiveRight): ActorRow | undefined {
  const owner = parseActor(read(target.owner, "cli"));
  return owner?.kind === "interactive" && owner.parent === undefined && owner.lifecycleUid !== undefined &&
    holdsLiveRight(owner, right, policy.pluginChannelsEnabled) &&
    livePolicyCurrent(policy, { ...target, actor: owner.actor, lifecycleUid: owner.lifecycleUid }) &&
    livePolicyPermits(policy, { ...target, actor: owner.actor, lifecycleUid: owner.lifecycleUid }, [], right, "person") ? owner : undefined;
}

function approverHolds(read: Read, target: LiveRightsTarget, policy: LiveRightsPolicy, grant: LiveRightsGrant, right: LiveRight): boolean {
  const person = { kind: "person" as const, owner: grant.approver, actor: grant.approverActor, lifecycleUid: grant.approverLifecycleUid };
  const approver = currentPerson(read, target, person, policy);
  const reviewer = { ...target, owner: person.owner, actor: person.actor, lifecycleUid: person.lifecycleUid };
  return approver !== undefined && livePolicyCurrent(policy, reviewer) &&
    holdsLiveRight(approver, right, policy.pluginChannelsEnabled) && livePolicyPermits(policy, reviewer, [], right, "person");
}

function starterHolds(dir: string, read: Read, starter: Starter, policy: LiveRightsPolicy, right: LiveRight, now: number): boolean {
  const { row, target, occurrence } = starter;
  if (!livePolicyCurrent(policy, target) || !livePolicyPermits(policy, target, row.startChain ?? [], right, row.kind === "interactive" ? "person" : "recipient")) return false;
  if (row.kind === "interactive") return holdsLiveRight(row, right, policy.pluginChannelsEnabled);
  const active = readLiveRightsLedger(dir, target, occurrence).grants.filter(grant =>
    (grant.effect === "restriction" || grant.expiresAt > now) && grantCovers(grant, right));
  if (active.some(grant => grant.effect === "restriction")) return false;
  return holdsLiveRight(row, right, policy.pluginChannelsEnabled) || (ownerHolds(read, target, policy, right) !== undefined &&
    active.some(grant => grant.effect === "grant" && approverHolds(read, target, policy, grant, right)));
}

export function withinLiveCeiling(dir: string, read: Read, target: LiveRightsTarget, row: TargetRow, policy: LiveRightsPolicy, right: LiveRight, now: number): boolean {
  if (!livePolicyPermits(policy, target, row.startChain, right, "recipient")) return false;
  const owner = ownerHolds(read, target, policy, right);
  if (!owner) return false;
  if (!row.managed) return right.kind === "channel" && owner.lifecycleUid === row.chatParentUid;
  return verifiedStarters(dir, read, target, row)?.every(starter => starterHolds(dir, read, starter, policy, right, now)) === true;
}

/** Old local grants have no hosted issuance edge. Bound those base rights by the standing starter chain. */
export function withinBaseCeiling(dir: string, read: Read, target: LiveRightsTarget, row: TargetRow, policy: LiveRightsPolicy, right: LiveRight, now: number): boolean {
  if (!row.managed) return withinLiveCeiling(dir, read, target, row, policy, right, now);
  if (row.managed.originalDelegation) {
    if (!livePolicyPermits(policy, target, row.startChain, right, "recipient") || !ownerHolds(read, target, policy, right)) return false;
    return verifiedStarters(dir, read, target, row)?.every(starter => holdsLiveRight(starter.row, right, policy.pluginChannelsEnabled) &&
      starterHolds(dir, read, starter, policy, right, now)) === true;
  }
  if (!livePolicyPermits(policy, target, row.startChain, right, "recipient")) return false;
  if (!row.managed.parent) return true;
  if (!ownerHolds(read, target, policy, right)) return false;
  const seen = new Set([`${target.owner}.${target.actor}`]);
  let child = row.managed;
  while (child.parent) {
    if (seen.has(child.parent)) throw liveUnavailable();
    seen.add(child.parent);
    const [owner, actor] = child.parent.split(".");
    const parent = owner && actor ? parseActor(read(owner, actor)) : undefined;
    if (!parent?.lifecycleUid || !holdsLiveRight(parent, right, policy.pluginChannelsEnabled)) return false;
    const current = { ...target, owner: parent.owner, actor: parent.actor, lifecycleUid: parent.lifecycleUid };
    if (!livePolicyCurrent(policy, current) || !livePolicyPermits(policy, current, parent.startChain ?? [], right, parent.kind === "interactive" ? "person" : "recipient")) return false;
    if (parent.kind === "interactive") return parent.parent === undefined;
    const occurrence = captureGrantOccurrence(dir, { owner: parent.owner, actor: parent.actor, uid: parent.lifecycleUid });
    if (!occurrence) throw liveUnavailable();
    if (readRevocationTombstone(dir, parent.owner, parent.actor, parent.lifecycleUid) ||
        readLiveRightsLedger(dir, current, occurrence.grantOccurrence).grants.some(grant => grant.effect === "restriction" && grantCovers(grant, right))) return false;
    child = parent;
  }
  return true;
}

function currentPerson(read: Read, target: LiveRightsTarget, person: LiveRightsPerson, policy: LiveRightsPolicy): ActorRow | undefined {
  if (person.kind !== "person" || !isDerivedOwner(person.owner) || person.owner === target.owner && person.actor === target.actor) return undefined;
  const row = parseActor(read(person.owner, person.actor));
  if (row?.kind !== "interactive" || row.lifecycleUid !== person.lifecycleUid || row.parent !== undefined) return undefined;
  const governs = policy.governs(person, target);
  if (typeof governs !== "boolean") throw liveUnavailable();
  return governs ? row : undefined;
}

export function liveReviewer(read: Read, target: LiveRightsTarget, person: LiveRightsPerson, policy: LiveRightsPolicy) {
  const row = currentPerson(read, target, person, policy);
  const reviewer = { ...target, owner: person.owner, actor: person.actor, lifecycleUid: person.lifecycleUid };
  if (!row || !livePolicyCurrent(policy, reviewer)) throw liveReviewerDenied();
  const mayGive = (right: LiveRight) => holdsLiveRight(row, right, policy.pluginChannelsEnabled) && livePolicyPermits(policy, reviewer, [], right, "person");
  const mayTakeAll = person.owner === target.owner || row.scope.includes("admin");
  return { mayGive, mayTakeAll, mayTake: (right: LiveRight) => mayTakeAll || mayGive(right) };
}

export const liveReviewerDenied = () => liveDenied("A signed-in person who governs the target and holds the affected rights is required.");

export function liveGrantRights(dir: string, read: Read, target: LiveRightsTarget, row: TargetRow, policy: LiveRightsPolicy, grant: LiveRightsGrant, now: number): LiveRight[] {
  if (grant.effect !== "grant" || grant.expiresAt <= now || grant.rights.length === 0) return [];
  return grant.rights.filter(right => approverHolds(read, target, policy, grant, right) && withinLiveCeiling(dir, read, target, row, policy, right, now));
}
