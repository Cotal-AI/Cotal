import type { AccessAction, AccessBaseGrant, AccessObject, AccessPrincipal, AccessRule } from "./access-evaluator.js";
import {
  forbids, isLive, ownerOf, principalKey, principalObject, readableBy, ruleMatches, selectorMatches, spawnerOf, whoMatches,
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
    grant.action === action && principalKey(grant.principal) === key
    && (grant.source === "standing" || (ownerIsMember(records, who) && spawnerHolds(records, holds, who))));
}

/** The rules that give `who` the action wherever their `which` and `same` reach: the author, the owner and each tag writer must hold it, and the author must not be forbidden `access` over `who`. */
export function supplyingRules(records: Records, holds: Holds, who: AccessPrincipal, action: AccessAction): Supplier[] {
  if (!isLive(records, who)) return [];
  const ownerHeld = who.kind === "person" || holds({ kind: "person", id: ownerOf(records, who) });
  if (!ownerHeld) return [];
  return records.rules.flatMap((rule): Supplier[] => {
    if (rule.effect !== "may" || rule.action !== action || !holds(rule.author)) return [];
    if (forbids(records, rule.author, "access", principalObject(who))) return [];
    const readable = readableBy(records, rule);
    const eligible: Eligible = assignment => readable(assignment) && holds(assignment.addedBy);
    return whoMatches(records, rule, who, eligible) ? [{ rule, eligible }] : [];
  });
}

function baseGrant(records: Records, holds: Holds, who: AccessPrincipal, action: AccessAction, object: AccessObject): boolean {
  return supplyingGrants(records, holds, who, action).some(grant => selectorMatches(records, grant.which, object, noTags));
}

function ruleSupplies(records: Records, holds: Holds, who: AccessPrincipal, action: AccessAction, object: AccessObject): boolean {
  return supplyingRules(records, holds, who, action).some(({ rule, eligible }) => ruleMatches(records, rule, who, object, eligible));
}

/**
 * The principals that hold `action` on `object`. Every test of an author, a tag writer, an owner or a
 * spawner reads the set found so far, and a pass adds whoever that set now justifies, until a pass
 * adds nobody. Nothing starts in the set, so rules that rest only on each other supply nothing.
 */
export function holders(records: Records, action: AccessAction, object: AccessObject): ReadonlySet<string> {
  const candidates = everyone(records).filter(who => !forbids(records, who, action, object));
  const held = new Set<string>();
  const holds: Holds = who => held.has(principalKey(who));
  for (let grew = true; grew;) {
    grew = false;
    for (const who of candidates) {
      const key = principalKey(who);
      if (held.has(key)) continue;
      if (baseGrant(records, holds, who, action, object) || ruleSupplies(records, holds, who, action, object)) {
        held.add(key);
        grew = true;
      }
    }
  }
  return held;
}
