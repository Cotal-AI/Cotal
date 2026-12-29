import { actionCovers, actionKey, isCall, isRegistered } from "./access-call.js";
import type { AccessAction, AccessBaseGrant, AccessObject, AccessPrincipal, AccessRule, AccessSelector } from "./access-evaluator.js";
import {
  forbidReaches, forbidRules, forbids, isLive, meetPattern, objectKey, ownerOf, principalKey, principalObject, readableBy, ruleMatches, selectorMatches, spawnerOf, whoMatches,
  type Eligible, type Records,
} from "./access-match.js";

/** Does this principal hold the access being decided? `holders` answers from the set it has found so far. */
export type Holds = (who: AccessPrincipal) => boolean;

/** A rule that supplies an action to a principal, with the tag records it may read for that. */
export type Supplier = { readonly rule: AccessRule; readonly eligible: Eligible };

const noTags: Eligible = () => false;

/** The most channel patterns the compile of one principal builds rows from. Provisional. */
export const CLOSURE_LIMIT = 256;

function everyone(records: Records): AccessPrincipal[] {
  return [
    ...[...records.people.keys()].map((id): AccessPrincipal => ({ kind: "person", id })),
    ...[...records.agents.keys()].map((agentUid): AccessPrincipal => ({ kind: "agent", agentUid })),
  ];
}

function ownerIsMember(records: Records, who: AccessPrincipal): boolean {
  if (who.kind === "person") return false;
  return records.people.get(ownerOf(records, who))?.active === true;
}

/** The launcher bound: a launch grant holds only while the spawner holds the same access, forbids included. */
function spawnerHolds(records: Records, holds: Holds, who: AccessPrincipal): boolean {
  const spawner = spawnerOf(records, who);
  return spawner === undefined || holds(spawner);
}

/** The grants no rule supplies that give `who` the action wherever their selector reaches: the space's own standing grants, and the launch grants within their bound. */
export function supplyingGrants(records: Records, holds: Holds, who: AccessPrincipal, action: AccessAction): AccessBaseGrant[] {
  if (!isLive(records, who)) return [];
  const key = principalKey(who);
  return records.grants.filter(grant =>
    actionCovers(grant.action, action) && principalKey(grant.principal) === key
    && (grant.source === "standing" || (ownerIsMember(records, who) && spawnerHolds(records, holds, who))));
}

/**
 * Does `person` prove ownership of the service instance a `call` rule grants? SPEC 15.3: "For a `call`
 * grant on the author's own service, proved ownership of the service instance counts as holding the
 * concrete call access, so the author needs no separate caller grant, and the requirement on the
 * person the subject acts for does not apply." Only the person whose key is the endpoint owner proves
 * it, and only while that person is a live member and no forbid stops them calling this command.
 */
function provesOwnership(records: Records, rule: AccessRule, person: AccessPrincipal, action: AccessAction): boolean {
  if (!isCall(rule.action) || !isCall(action) || person.kind !== "person" || person.id !== rule.action.endpoint[1]) return false;
  return isLive(records, person) && !forbids(records, person, action, { kind: "endpoint", id: action.endpoint });
}

/** SPEC 15.2: "A `call` grant needs the writer to act as the proved owner of the targeted service instance". A writer acting for anyone else supplies none, whatever access they hold. */
function writtenForOwner(rule: AccessRule): boolean {
  return !isCall(rule.action) || rule.authorOwner === rule.action.endpoint[1];
}

/** The rules that give `who` the action wherever their `which` and `same` reach: the author, the owner and each tag writer must hold it, and the author must not be forbidden `access` over `who`. */
export function supplyingRules(records: Records, holds: Holds, who: AccessPrincipal, action: AccessAction, tagHolds: Holds = holds): Supplier[] {
  if (!isLive(records, who)) return [];
  const ownerHeld = who.kind === "person" || holds({ kind: "person", id: ownerOf(records, who) });
  return records.rules.flatMap((rule): Supplier[] => {
    if (rule.effect !== "may" || !actionCovers(rule.action, action) || !writtenForOwner(rule)) return [];
    if (!provesOwnership(records, rule, rule.author, action) && !(ownerHeld && holds(rule.author))) return [];
    if (forbids(records, rule.author, "access", principalObject(who))) return [];
    const readable = readableBy(records, rule);
    const eligible: Eligible = assignment => readable(assignment) && (provesOwnership(records, rule, assignment.addedBy, action) || tagHolds(assignment.addedBy));
    return whoMatches(records, rule, who, eligible) ? [{ rule, eligible }] : [];
  });
}

function baseGrant(records: Records, holds: Holds, who: AccessPrincipal, action: AccessAction, object: AccessObject): boolean {
  return supplyingGrants(records, holds, who, action).some(grant => selectorMatches(records, grant.which, object, noTags));
}

function ruleSupplies(records: Records, holds: Holds, who: AccessPrincipal, action: AccessAction, object: AccessObject): boolean {
  return supplyingRules(records, holds, who, action).some(({ rule, eligible }) => ruleMatches(records, rule, who, object, eligible));
}

type Supplied = (who: AccessPrincipal, holds: Holds) => boolean;

/**
 * The principals among `candidates` that `supplied` justifies. Every test of an author, a tag writer,
 * an owner or a spawner reads the set found so far, and a pass adds whoever that set now justifies,
 * until a pass adds nobody. Nothing starts in the set, so rules that rest only on each other supply
 * nothing.
 */
function fixpoint(candidates: readonly AccessPrincipal[], supplied: Supplied, observe?: () => void): ReadonlySet<string> {
  observe?.();
  const held = new Set<string>();
  const holds: Holds = who => held.has(principalKey(who));
  for (let grew = true; grew;) {
    grew = false;
    for (const who of candidates) {
      const key = principalKey(who);
      if (held.has(key)) continue;
      if (supplied(who, holds)) {
        held.add(key);
        grew = true;
      }
    }
  }
  return held;
}

/** The holders found for each action and object of one set of records, which never changes after it is read. */
const found = new WeakMap<Records, Map<string, ReadonlySet<string>>>();

/** The principals that hold `action` on `object`. A decision, the sources of a row and the payload authority of a name share one fixpoint. */
export function holders(records: Records, action: AccessAction, object: AccessObject): ReadonlySet<string> {
  const memo = found.get(records) ?? new Map<string, ReadonlySet<string>>();
  found.set(records, memo);
  const key = `${actionKey(action)} ${objectKey(object)}`;
  const known = memo.get(key);
  if (known !== undefined) return known;
  if (isCall(action) && !isRegistered(records.instances, action)) {
    const none: ReadonlySet<string> = new Set();
    memo.set(key, none);
    return none;
  }
  const candidates = everyone(records).filter(who => !forbids(records, who, action, object));
  const held = fixpoint(candidates, (who, holds) => baseGrant(records, holds, who, action, object) || ruleSupplies(records, holds, who, action, object),
    () => records.observe?.("holders", action, object));
  memo.set(key, held);
  return held;
}

function ownsPayload(records: Records, who: AccessPrincipal, owner: string): boolean {
  if (!isLive(records, who)) return false;
  const holder = ownerOf(records, who);
  const person = records.people.get(holder);
  return holder === owner || (person?.active === true && person.spaceOwner === true);
}

type Sources = { readonly grants: AccessBaseGrant[]; readonly rules: AccessRule[] };

/** The exact sources of `read` on the name: a standing grant, a launch grant whose represented owner holds, or a rule with no `same`. The author, the owner and the spawner are read from `holds`, and who-side tag writers from `chatHolds`. */
function exactSources(records: Records, holds: Holds, chatHolds: Holds, who: AccessPrincipal, object: AccessObject): Sources {
  const ownerHolds = holds({ kind: "person", id: ownerOf(records, who) });
  return {
    grants: supplyingGrants(records, holds, who, "read").filter(item =>
      "id" in item.which && selectorMatches(records, item.which, object, noTags) && (item.source === "standing" || ownerHolds)),
    rules: supplyingRules(records, holds, who, "read", chatHolds).filter(({ rule, eligible }) =>
      "id" in rule.which && rule.same === undefined && ruleMatches(records, rule, who, object, eligible)).map(({ rule }) => rule),
  };
}

const holdsIn = (held: ReadonlySet<string>): Holds => who => held.has(principalKey(who));

/** The principals with payload authority over the event channel of `owner`: its owner, an active space owner, or a holder of `read` on exactly that name through an exact source. */
export function payloadHolders(records: Records, object: AccessObject, owner: string): ReadonlySet<string> {
  const chatHolds = holdsIn(holders(records, "read", object));
  const candidates = everyone(records).filter(who => !forbids(records, who, "read", object));
  return fixpoint(candidates, (who, holds) => {
    if (ownsPayload(records, who, owner)) return true;
    const { grants, rules } = exactSources(records, holds, chatHolds, who, object);
    return grants.length > 0 || rules.length > 0;
  }, () => records.observe?.("payloadHolders", "read", object));
}

/** The exact sources that give `who` payload authority, read against the `held` that `payloadHolders` found. Undefined for a principal with none, and for one that has it by ownership. */
export function payloadSources(records: Records, held: ReadonlySet<string>, who: AccessPrincipal, object: AccessObject, owner: string): Sources | undefined {
  if (!held.has(principalKey(who)) || ownsPayload(records, who, owner)) return undefined;
  return exactSources(records, holdsIn(held), holdsIn(holders(records, "read", object)), who, object);
}

/** The pattern a selector names, or none. */
const selectorPattern = (which: AccessSelector): string | undefined => ("pattern" in which ? which.pattern : undefined);

/** The pattern a rule supplies as a whole, or none for a rule with a channel-side condition or `same`. */
export const uniformPattern = (rule: AccessRule): string | undefined => (rule.same === undefined ? selectorPattern(rule.which) : undefined);

/** Holds for everyone, so that a walk that asks `supplyingGrants` and `supplyingRules` finds every grant and rule that could supply a principal, a superset of what `holders` finds. */
const anyone: Holds = () => true;

type Walked = { readonly patterns: readonly (string | undefined)[]; readonly next: readonly AccessPrincipal[] };

/** The patterns that can supply `who` the action or forbid it, and the principals whose own access those suppliers rest on. A principal nothing supplies gives neither. */
function walkStep(records: Records, who: AccessPrincipal, action: AccessAction): Walked {
  const grants = supplyingGrants(records, anyone, who, action);
  const rules = supplyingRules(records, anyone, who, action);
  if (grants.length === 0 && rules.length === 0) return { patterns: [], next: [] };
  const spawner = grants.length > 0 ? spawnerOf(records, who) : undefined;
  const tagged = records.assignments.get(principalKey(who)) ?? [];
  const next: AccessPrincipal[] = spawner === undefined ? [] : [spawner];
  for (const { rule, eligible } of rules) next.push(rule.author, ...tagged.filter(eligible).map(assignment => assignment.addedBy));
  if (rules.length > 0 && who.kind === "agent") next.push({ kind: "person", id: ownerOf(records, who) });
  const forbidden = forbidRules(records, who, action).filter(forbid => forbidReaches(records, forbid));
  return {
    patterns: [...grants.map(grant => selectorPattern(grant.which)), ...rules.map(({ rule }) => uniformPattern(rule)), ...forbidden.map(({ rule }) => uniformPattern(rule))],
    next,
  };
}

/** The patterns of the grants and rules that can supply `subject` the action, through its authors, owners, spawners and the writers of the tags on it, and of the forbids that reach any of them. Undefined once there are more than `CLOSURE_LIMIT`. */
function supplyPatterns(records: Records, subject: AccessPrincipal, action: AccessAction): Set<string> | undefined {
  const named = new Set<string>();
  const queue: AccessPrincipal[] = [subject];
  const seen = new Set([principalKey(subject)]);
  for (const who of queue) {
    const { patterns, next } = walkStep(records, who, action);
    for (const pattern of patterns) {
      if (pattern === undefined) continue;
      named.add(pattern);
      if (named.size > CLOSURE_LIMIT) return undefined;
    }
    for (const principal of next) if (!seen.has(principalKey(principal))) {
      seen.add(principalKey(principal));
      queue.push(principal);
    }
  }
  return named;
}

/** The closure of one principal's patterns, or the refusal of a list past `CLOSURE_LIMIT`. */
type Closure = { readonly kind: "closure"; readonly patterns: string[] } | { readonly kind: "over-limit" };

/** The channel patterns that can matter to `subject` for the action, and every pattern that two of them share, so that a region the patterns tell apart is itself a pattern of the list. A region that an exact ID or a tag condition makes is not in the list: the row pass judges those by name. Stops as soon as the list would pass `CLOSURE_LIMIT`. */
export function relevantClosure(records: Records, subject: AccessPrincipal, action: AccessAction): Closure {
  const named = supplyPatterns(records, subject, action);
  if (named === undefined) return { kind: "over-limit" };
  const plugin = records.pluginChannelsEnabled;
  const closure = [...named].sort();
  for (let i = 0; i < closure.length; i++) {
    for (let j = 0; j < i; j++) {
      const meet = meetPattern(closure[i], closure[j], plugin);
      if (meet !== undefined && !closure.includes(meet)) closure.push(meet);
      if (closure.length > CLOSURE_LIMIT) return { kind: "over-limit" };
    }
  }
  return { kind: "closure", patterns: closure.sort() };
}

/** The grants and rules that give `who` the action on this one object, read against the holders `evaluateAccess` finds for it. The read is empty for a principal outside those holders, so a caller that reads it for a refused decision never names a grant or a rule that the evaluator does not honour. */
export function sourcesAt(records: Records, action: AccessAction, who: AccessPrincipal, object: AccessObject): { grants: AccessBaseGrant[]; rules: AccessRule[] } {
  const held = holders(records, action, object);
  const holds: Holds = principal => held.has(principalKey(principal));
  if (!holds(who)) return { grants: [], rules: [] };
  return {
    grants: supplyingGrants(records, holds, who, action).filter(grant => selectorMatches(records, grant.which, object, noTags)),
    rules: supplyingRules(records, holds, who, action).filter(({ rule, eligible }) => ruleMatches(records, rule, who, object, eligible)).map(({ rule }) => rule),
  };
}
