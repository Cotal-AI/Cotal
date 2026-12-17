import { isDeepStrictEqual } from "node:util";
import { actorKey, tagFactKey, type ProvedTagDomain, type TagFact } from "./channel-tag-effect-domain.js";
import { matchesRuleTags, matchesTagSubject, trustsTagOwner, withinTagRuleReach, type TagActor, type TagRule } from "./channel-tag-match.js";
import type { AssignmentRecord } from "./channel-tag-policy.js";
import type { PersonId } from "./channel-tag-store.js";

export type EffectAssignment = { object: AssignmentRecord["object"]; owner: PersonId;
  tag: string; writer: TagActor };
export type EffectGrant = { id: string; fact: TagFact; requires: readonly TagFact[]; baseline: boolean };
export const assignmentSource = (row: EffectAssignment) => JSON.stringify([row.object.kind, row.object.id, row.tag, row.owner]);
export const restrictionKey = (kind: "grant" | "rule" | "assignment", source: string) => JSON.stringify([kind, source]);
export type EffectRule = TagRule & { who: NonNullable<TagRule["who"]>; author: TagActor };
type Application = { rule: EffectRule; fact: TagFact; key: string };

function applications(domain: ProvedTagDomain, rules: readonly EffectRule[]): Application[] {
  return rules.flatMap((rule) => domain.facts.filter((fact) => fact.channel === rule.target && fact.action === rule.action)
    .map((fact) => ({ rule, fact, key: tagFactKey(fact) })));
}

function onSubject(domain: ProvedTagDomain, rule: EffectRule, actor: TagActor) {
  const { owner } = domain.principals.get(actorKey(actor))!;
  const author = domain.principals.get(actorKey(rule.author))!;
  return withinTagRuleReach(rule, actor, owner, rule.author, author.owner, domain.spaceOwner) && matchesTagSubject(rule.who, actor, owner);
}

function witnesses(rule: TagRule, channel: string, subject: TagActor, assignments: readonly EffectAssignment[]) {
  const object: EffectAssignment[] = [], peer: EffectAssignment[] = [];
  for (const row of assignments) {
    if (!trustsTagOwner(rule, row.owner)) continue;
    if (row.object.kind === "channel" && row.object.id === channel) object.push(row);
    if (row.object.kind === subject.kind && (row.object.kind === "agent" || row.object.kind === "person") && row.object.id === subject.id) peer.push(row);
  }
  return { object, peer };
}

function forbiddenFacts(domain: ProvedTagDomain, rules: readonly Application[], assignments: readonly EffectAssignment[]) {
  const forbidden = new Set<string>();
  for (const { rule, fact, key } of rules) {
    if ((fact.action === "tags" || fact.action === "access") && fact.principal.kind === "person"
      && isDeepStrictEqual(fact.principal.id, domain.spaceOwner)) continue;
    const subjects = [fact.principal, ...domain.ancestors.get(actorKey(fact.principal))!.map(({ actor }) => actor)];
    for (const subject of subjects) {
      if (!onSubject(domain, rule, subject)) continue;
      const { object, peer } = witnesses(rule, fact.channel, subject, assignments);
      if (matchesRuleTags(rule, object, peer, object, peer)) forbidden.add(key);
    }
  }
  return forbidden;
}

function ruleGrants(domain: ProvedTagDomain, { rule, fact }: Application, assignments: readonly EffectAssignment[], facts: Set<string>, ownerOnly?: PersonId) {
  const { principal, channel, action } = fact;
  if (!onSubject(domain, rule, principal)) return false;
  const capAction = rule.side === "object" ? "access" : action;
  const capped = (actor: TagActor) => {
    const entry = domain.principals.get(actorKey(actor))!;
    return entry.live && (rule.side !== "object" || isDeepStrictEqual(entry.owner, domain.spaceOwner))
      && facts.has(tagFactKey({ principal: actor, channel, action: capAction }));
  };
  if (!capped(rule.author)) return false;
  if (rule.side === "subject" && principal.kind === "agent") {
    const subject = domain.principals.get(actorKey(principal))!;
    if (!capped({ kind: "person", id: subject.owner })) return false;
  }
  const { object, peer } = witnesses(rule, channel, principal, assignments);
  return matchesRuleTags(rule, object, peer, object.filter((row) => capped(row.writer) && (ownerOnly === undefined || isDeepStrictEqual(row.owner, ownerOnly))),
    peer.filter((row) => capped(row.writer) && (ownerOnly === undefined || isDeepStrictEqual(row.owner, ownerOnly))));
}

export function tagFixedPoint(domain: ProvedTagDomain, rules: readonly EffectRule[], seeds: readonly EffectGrant[],
  assignments: readonly EffectAssignment[], removed: ReadonlySet<string>, ownerOnly?: PersonId,
) {
  const applicable = applications(domain, rules.filter(({ id }) => !removed.has(restrictionKey("rule", id))));
  assignments = assignments.filter((row) => !removed.has(restrictionKey("assignment", assignmentSource(row))));
  const forbidden = forbiddenFacts(domain, applicable.filter(({ rule }) => rule.forbid), assignments);
  const unblocked = (key: string) => domain.ceilings.has(key) && !forbidden.has(key);
  const facts = new Set<string>();
  const visible = (fact: TagFact) => {
    const { principal, action, channel } = fact;
    if (action === "discover" || (action === "tags" || action === "access") && principal.kind === "person"
      && isDeepStrictEqual(principal.id, domain.spaceOwner)) return true;
    return facts.has(tagFactKey({ principal, channel, action: "discover" }));
  };
  const grants = applicable.filter(({ rule, key }) => !rule.forbid && unblocked(key)
    && (ownerOnly === undefined || isDeepStrictEqual(domain.principals.get(actorKey(rule.author))!.owner, ownerOnly)));
  const seedGrants = seeds.filter(({ id, fact }) => !removed.has(restrictionKey("grant", id)) && unblocked(tagFactKey(fact)));
  // Forbids, exceptions and ceilings are fixed for this view. Only positive dependencies remain.
  // Every nonfinal sweep adds a coordinate of the closed domain that the facts did not hold.
  for (let sweep = 0; sweep <= domain.facts.length; sweep++) {
    const size = facts.size;
    for (const { fact, requires } of seedGrants) {
      if (visible(fact) && requires.every((cap) => facts.has(tagFactKey(cap)))) facts.add(tagFactKey(fact));
    }
    for (const entry of grants) {
      if (!facts.has(entry.key) && visible(entry.fact) && ruleGrants(domain, entry, assignments, facts, ownerOnly)) facts.add(entry.key);
    }
    if (facts.size === size) return facts;
  }
  throw new Error("ChannelTagFixedPointBoundExceeded: grant added outside the finite domain");
}
