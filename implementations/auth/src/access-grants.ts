import type { AccessAction, AccessObject, AccessPrincipal, AccessRule } from "./access-evaluator.js";
import {
  forbids, isLive, ownerOf, principalKey, principalObject, readableBy, ruleMatches, selectorMatches, spawnerOf,
  type Eligible, type Records,
} from "./access-match.js";

type Held = ReadonlySet<string>;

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
function spawnerHolds(records: Records, held: Held, who: AccessPrincipal): boolean {
  const spawner = spawnerOf(records, who);
  return spawner === undefined || held.has(principalKey(spawner));
}

/** A grant no rule supplies: the space's own standing grants, and the launch grants within their bound. */
function baseGrant(records: Records, held: Held, who: AccessPrincipal, action: AccessAction, object: AccessObject): boolean {
  const key = principalKey(who);
  return isLive(records, who) && records.grants.some(grant =>
    grant.action === action && principalKey(grant.principal) === key
    && selectorMatches(records, grant.which, object, noTags)
    && (grant.source === "standing" || (ownerIsMember(records, who) && spawnerHolds(records, held, who))));
}

function ruleGrants(records: Records, held: Held, rule: AccessRule, who: AccessPrincipal, action: AccessAction, object: AccessObject): boolean {
  if (rule.effect !== "may" || rule.action !== action || !held.has(principalKey(rule.author))) return false;
  if (forbids(records, rule.author, "access", principalObject(who))) return false;
  const readable = readableBy(records, rule);
  const eligible: Eligible = assignment => readable(assignment) && held.has(principalKey(assignment.addedBy));
  return ruleMatches(records, rule, who, object, eligible);
}

function ruleSupplies(records: Records, held: Held, who: AccessPrincipal, action: AccessAction, object: AccessObject): boolean {
  if (!isLive(records, who)) return false;
  const ownerHeld = who.kind === "person" || held.has(principalKey({ kind: "person", id: ownerOf(records, who) }));
  if (!ownerHeld) return false;
  return records.rules.some(rule => ruleGrants(records, held, rule, who, action, object));
}

/**
 * The principals that hold `action` on `object`. Every test of an author, a tag writer, an owner or a
 * spawner reads the set found so far, and a pass adds whoever that set now justifies, until a pass
 * adds nobody. Nothing starts in the set, so rules that rest only on each other supply nothing.
 */
export function holders(records: Records, action: AccessAction, object: AccessObject): Held {
  const candidates = everyone(records).filter(who => !forbids(records, who, action, object));
  const held = new Set<string>();
  for (let grew = true; grew;) {
    grew = false;
    for (const who of candidates) {
      const key = principalKey(who);
      if (held.has(key)) continue;
      if (baseGrant(records, held, who, action, object) || ruleSupplies(records, held, who, action, object)) {
        held.add(key);
        grew = true;
      }
    }
  }
  return held;
}
