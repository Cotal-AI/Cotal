import { channelInAllow, patternsOverlap } from "@cotal-ai/core";
import { actionCovers } from "./access-call.js";
import type {
  AccessAction, AccessAgent, AccessAssignment, AccessBaseGrant, AccessEntry, AccessInstance, AccessObject, AccessPerson, AccessPrincipal, AccessRule, AccessSelector,
} from "./access-evaluator.js";

/** Told once for each fixpoint a decision runs, with the action and object it decides. */
export type FixpointObserver = (label: "holders" | "payloadHolders", action: AccessAction, object: AccessObject) => void;

/** The records an evaluation reads, already validated and indexed. */
export type Records = {
  readonly observe?: FixpointObserver;
  readonly rules: readonly AccessRule[];
  readonly assignments: ReadonlyMap<string, readonly AccessAssignment[]>;
  readonly people: ReadonlyMap<string, AccessPerson>;
  readonly agents: ReadonlyMap<string, AccessAgent>;
  readonly grants: readonly AccessBaseGrant[];
  readonly instances: readonly AccessInstance[];
  /** Whether the space routes plugin channels (SPEC 7.1), so that a chat pattern never covers `ext.<plugin>.*`. */
  readonly pluginChannelsEnabled: boolean;
};

/** Which assignments a rule may read for a match. */
export type Eligible = (assignment: AccessAssignment) => boolean;

export const idKey = (kind: string, id: unknown): string => `${kind}:${JSON.stringify(id)}`;

export const objectKey = (object: AccessObject): string => idKey(object.kind, object.id);

/** A principal is a person or an agent. Any other shape is unreadable and is never taken for the other kind. */
export function neitherKind(principal: never): never {
  throw new Error(`unreadable-input: a principal is neither a person nor an agent: ${JSON.stringify(principal)}`);
}

export function principalObject(principal: AccessPrincipal): AccessObject {
  if (principal.kind === "person") return { kind: "person", id: principal.id };
  if (principal.kind === "agent") return { kind: "agent", id: principal.agentUid };
  return neitherKind(principal);
}

export const principalKey = (principal: AccessPrincipal): string => objectKey(principalObject(principal));

function recordedAgent(records: Records, agentUid: string): AccessAgent {
  const agent = records.agents.get(agentUid);
  if (agent === undefined) throw new Error(`unreadable-input: agent ${agentUid} is not recorded`);
  return agent;
}

export function ownerOf(records: Records, principal: AccessPrincipal): string {
  if (principal.kind === "person") return principal.id;
  if (principal.kind === "agent") return recordedAgent(records, principal.agentUid).owner;
  return neitherKind(principal);
}

export function isLive(records: Records, principal: AccessPrincipal): boolean {
  if (principal.kind === "person") return records.people.get(principal.id)?.active === true;
  if (principal.kind === "agent") return records.agents.get(principal.agentUid)?.active === true;
  return neitherKind(principal);
}

function isSpaceOwnerNow(records: Records, key: string): boolean {
  const person = records.people.get(key);
  return person?.active === true && person.spaceOwner === true;
}

/** A rule reads a tag from its own owner's assignments, and from a current space owner's when it says so. */
export function readableBy(records: Records, rule: AccessRule): Eligible {
  return assignment => assignment.writerOwner === rule.authorOwner || (rule.spaceOwnerTags && isSpaceOwnerNow(records, assignment.writerOwner));
}

function tagsOn(records: Records, object: AccessObject, eligible: Eligible): string[] {
  return (records.assignments.get(objectKey(object)) ?? []).filter(eligible).map(assignment => assignment.tag);
}

function conditionMet(condition: string, tags: readonly string[]): boolean {
  return condition.endsWith("*") ? tags.some(tag => tag.startsWith(condition.slice(0, -1))) : tags.includes(condition);
}

export function selectorMatches(records: Records, selector: AccessSelector, object: AccessObject, eligible: Eligible): boolean {
  if (selector.kind !== object.kind) return false;
  if ("id" in selector) return idKey(selector.kind, selector.id) === objectKey(object);
  if ("pattern" in selector) return object.kind === "channel" && channelInAllow([selector.pattern], object.id, records.pluginChannelsEnabled);
  if ("tags" in selector) {
    const tags = tagsOn(records, object, eligible);
    return selector.tags.every(condition => conditionMet(condition, tags));
  }
  return true;
}

function valuesOf(tags: readonly string[], name: string): string[] {
  return tags.filter(tag => tag.startsWith(`${name}:`)).map(tag => tag.slice(name.length + 1));
}

function sameMet(records: Records, same: readonly string[] | undefined, subject: AccessObject, object: AccessObject, eligible: Eligible): boolean {
  if (same === undefined) return true;
  const onSubject = tagsOn(records, subject, eligible);
  const onObject = tagsOn(records, object, eligible);
  return same.every(name => valuesOf(onSubject, name).some(value => valuesOf(onObject, name).includes(value)));
}

/** Does the rule's who side and reach match this principal, reading tags through `eligible`? */
export function whoMatches(records: Records, rule: AccessRule, who: AccessPrincipal, eligible: Eligible): boolean {
  if (!selectorMatches(records, rule.who, principalObject(who), eligible)) return false;
  if ("id" in rule.who || rule.reach !== "owner") return true;
  return who.kind !== "person" && ownerOf(records, who) === rule.authorOwner;
}

/** Does the rule's selectors, reach and `same` match this subject and object, reading tags through `eligible`? */
export function ruleMatches(records: Records, rule: AccessRule, who: AccessPrincipal, object: AccessObject, eligible: Eligible): boolean {
  if (!whoMatches(records, rule, who, eligible)) return false;
  return selectorMatches(records, rule.which, object, eligible) && sameMet(records, rule.same, principalObject(who), object, eligible);
}

/** The recorded chain, or undefined for a retired record that carries none. Absent is not an empty chain, which would be a shorter one. */
const chainOf = (records: Records, agentUid: string): readonly AccessEntry[] | undefined => recordedAgent(records, agentUid).startChain;

function entryPrincipal(entry: AccessEntry): AccessPrincipal {
  if (entry.kind === "person") return { kind: "person", id: entry.id };
  if (entry.kind === "agent") return { kind: "agent", agentUid: entry.id };
  return neitherKind(entry);
}

/** The agent that started this one, or undefined for a person and for a run no agent started. */
export function spawnerOf(records: Records, principal: AccessPrincipal): AccessPrincipal | undefined {
  if (principal.kind === "person") return undefined;
  if (principal.kind === "agent") {
    const nearest = chainOf(records, principal.agentUid)?.[0];
    return nearest?.kind === "agent" ? entryPrincipal(nearest) : undefined;
  }
  return neitherKind(principal);
}

/** The principal and, for an agent, every entity in its recorded start chain, however they have since changed. */
export function reachedBy(records: Records, subject: AccessPrincipal): AccessPrincipal[] {
  if (subject.kind === "person") return [subject];
  if (subject.kind === "agent") {
    const chain = chainOf(records, subject.agentUid);
    return chain === undefined ? [subject] : [subject, ...chain.map(entryPrincipal)];
  }
  return neitherKind(subject);
}

/** A forbid of `tags` or `access` never applies to a space owner acting as a person, nor through a start chain that names one. */
function exemptOwner(records: Records, who: AccessPrincipal, action: AccessAction): boolean {
  return who.kind === "person" && (action === "tags" || action === "access") && isSpaceOwnerNow(records, who.id);
}

/** A stored forbid of one action, with the entities it is tested against for one subject: the subject and its start chain, less the exempt space owners. */
export type ForbidRule = { readonly rule: AccessRule; readonly reached: readonly AccessPrincipal[] };

export function forbidRules(records: Records, subject: AccessPrincipal, action: AccessAction): ForbidRule[] {
  const reached = reachedBy(records, subject).filter(who => !exemptOwner(records, who, action));
  return records.rules.filter(rule => rule.effect === "may-not" && actionCovers(rule.action, action)).map(rule => ({ rule, reached }));
}

/** Does the forbid's who side match any entity it is tested against? */
export function forbidReaches(records: Records, { rule, reached }: ForbidRule): boolean {
  return reached.some(who => whoMatches(records, rule, who, readableBy(records, rule)));
}

/** Does the forbid match this object, through any entity it is tested against? */
export function forbidHits(records: Records, { rule, reached }: ForbidRule, object: AccessObject): boolean {
  return reached.some(who => ruleMatches(records, rule, who, object, readableBy(records, rule)));
}

/** Is any stored forbid applicable to this subject, action and object? No author cap applies to a forbid. */
export function forbids(records: Records, subject: AccessPrincipal, action: AccessAction, object: AccessObject): boolean {
  return forbidRules(records, subject, action).some(forbid => forbidHits(records, forbid, object));
}

/** Every stored forbid applicable to this subject, action and object. */
export function hittingForbidRules(records: Records, subject: AccessPrincipal, action: AccessAction, object: AccessObject): AccessRule[] {
  return forbidRules(records, subject, action).filter(forbid => forbidHits(records, forbid, object)).map(({ rule }) => rule);
}

function namesIn(records: Records, rules: readonly AccessRule[]): string[] {
  const names = new Set<string>();
  for (const list of records.assignments.values())
    for (const assignment of list) if (assignment.object.kind === "channel") names.add(assignment.object.id);
  const named = (which: AccessSelector): void => {
    if (which.kind === "channel" && "id" in which && typeof which.id === "string") names.add(which.id);
  };
  for (const rule of rules) named(rule.which);
  for (const grant of records.grants) named(grant.which);
  return [...names].sort();
}

/** Every concrete channel name the records mention: tagged, or named by an ID, a forbid's included. These are the names a tag condition or `same` can match, whether or not a channel exists. */
export function channelNames(records: Records): string[] {
  return namesIn(records, records.rules);
}

/** The names of `channelNames` without those only a forbid names, so a forbid never adds a name that an allow row can come from. */
export function allowedChannelNames(records: Records): string[] {
  return namesIn(records, records.rules.filter(rule => rule.effect === "may"));
}

/** Does the forbid reach some channel under `pattern`? A pattern with no channel-side condition decides it alone; any other form is read through the names the records mention. */
function forbidOverlaps(records: Records, forbid: ForbidRule, pattern: string): boolean {
  const { which, same } = forbid.rule;
  if ("pattern" in which && same === undefined) return patternsOverlap(which.pattern, pattern, records.pluginChannelsEnabled);
  return channelNames(records).some(name =>
    channelInAllow([pattern], name, records.pluginChannelsEnabled) && forbidHits(records, forbid, { kind: "channel", id: name }));
}

/** Does a stored forbid applicable to `who` reach some channel under `pattern`? */
export function forbidsOver(records: Records, who: AccessPrincipal, action: AccessAction, pattern: string): boolean {
  return forbidRules(records, who, action).some(forbid => forbidReaches(records, forbid) && forbidOverlaps(records, forbid, pattern));
}
