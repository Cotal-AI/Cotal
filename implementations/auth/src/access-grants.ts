import { patternCovers } from "@cotal-ai/core";
import { actionCovers, actionKey, isCall, isRegistered } from "./access-call.js";
import type { AccessAction, AccessBaseGrant, AccessObject, AccessPrincipal, AccessRule, AccessSelector } from "./access-evaluator.js";
import {
  forbids, forbidsOver, isLive, objectKey, ownerOf, principalKey, principalObject, reachedBy, readableBy, ruleMatches, selectorMatches, spawnerOf, whoMatches,
  type Eligible, type Records,
} from "./access-match.js";

/** Does this principal hold the access being decided? `holders` answers from the set it has found so far. */
export type Holds = (who: AccessPrincipal) => boolean;

/** A rule that supplies an action to a principal, with the tag records it may read for that. */
export type Supplier = { readonly rule: AccessRule; readonly eligible: Eligible };

const noTags: Eligible = () => false;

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

/** An exact source of `read` on the name: a standing grant, a launch grant whose represented owner holds, or a rule with no `same`. The author, the owner and the spawner are read from `holds`, and who-side tag writers from `chatHolds`. */
function exactSource(records: Records, holds: Holds, chatHolds: Holds, who: AccessPrincipal, object: AccessObject): boolean {
  const ownerHolds = holds({ kind: "person", id: ownerOf(records, who) });
  const grant = supplyingGrants(records, holds, who, "read").some(item =>
    "id" in item.which && selectorMatches(records, item.which, object, noTags) && (item.source === "standing" || ownerHolds));
  return grant || supplyingRules(records, holds, who, "read", chatHolds).some(({ rule, eligible }) =>
    "id" in rule.which && rule.same === undefined && ruleMatches(records, rule, who, object, eligible));
}

/** The principals with payload authority over the event channel of `owner`: its owner, an active space owner, or a holder of `read` on exactly that name through an exact source. */
export function payloadHolders(records: Records, object: AccessObject, owner: string): ReadonlySet<string> {
  const chat = holders(records, "read", object);
  const chatHolds: Holds = who => chat.has(principalKey(who));
  const candidates = everyone(records).filter(who => !forbids(records, who, "read", object));
  return fixpoint(candidates, (who, holds) => ownsPayload(records, who, owner) || exactSource(records, holds, chatHolds, who, object),
    () => records.observe?.("payloadHolders", "read", object));
}

/** The pattern a selector names, or none. */
export const selectorPattern = (which: AccessSelector): string | undefined => ("pattern" in which ? which.pattern : undefined);

/** The pattern a rule supplies as a whole, or none for a rule with a channel-side condition or `same`. */
export const uniformPattern = (rule: AccessRule): string | undefined => (rule.same === undefined ? selectorPattern(rule.which) : undefined);

function coversPattern(records: Records, action: AccessAction, pattern: string): Supplied {
  const plugin = records.pluginChannelsEnabled;
  const covers = (supplied: string | undefined): boolean => supplied !== undefined && patternCovers(supplied, pattern, plugin);
  return (who, holds) =>
    supplyingGrants(records, holds, who, action).some(grant => covers(selectorPattern(grant.which)))
    || supplyingRules(records, holds, who, action).some(({ rule }) => covers(uniformPattern(rule)));
}

/**
 * The principals that hold `action` on every channel under `pattern`. A principal a forbid reaches
 * anywhere under it holds none of it, except `except` and the entities of its start chain, whose
 * forbids lower to deny rows of `except` and do not narrow its pattern rows.
 */
export function patternHolders(records: Records, action: AccessAction, pattern: string, except: AccessPrincipal): ReadonlySet<string> {
  const keep = new Set(reachedBy(records, except).map(principalKey));
  const candidates = everyone(records).filter(who => keep.has(principalKey(who)) || !forbidsOver(records, who, action, pattern));
  return fixpoint(candidates, coversPattern(records, action, pattern));
}

/** What gives a principal `action` somewhere: its supplying grants and rules, read against everyone who holds any of it. */
export function sourcesOf(records: Records, action: AccessAction, who: AccessPrincipal): { grants: AccessBaseGrant[]; rules: Supplier[] } {
  const some = fixpoint(everyone(records), (principal, holds) =>
    supplyingGrants(records, holds, principal, action).length > 0 || supplyingRules(records, holds, principal, action).length > 0);
  const holds: Holds = principal => some.has(principalKey(principal));
  return { grants: supplyingGrants(records, holds, who, action), rules: supplyingRules(records, holds, who, action) };
}

/** The grants and rules that give `who` the action on this one object, read against the holders `evaluateAccess` finds for it. */
export function sourcesAt(records: Records, action: AccessAction, who: AccessPrincipal, object: AccessObject): { grants: AccessBaseGrant[]; rules: AccessRule[] } {
  const held = holders(records, action, object);
  const holds: Holds = principal => held.has(principalKey(principal));
  return {
    grants: supplyingGrants(records, holds, who, action).filter(grant => selectorMatches(records, grant.which, object, noTags)),
    rules: supplyingRules(records, holds, who, action).filter(({ rule, eligible }) => ruleMatches(records, rule, who, object, eligible)).map(({ rule }) => rule),
  };
}
