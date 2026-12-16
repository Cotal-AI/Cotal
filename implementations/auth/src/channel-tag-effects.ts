import { isDeepStrictEqual } from "node:util";
import { actorKey, readTagDomain, readTagFact, tagFactKey, type ProvedTagDomain, type TagEffectDomain, type TagFact } from "./channel-tag-effect-domain.js";
import { closeTagProfiles } from "./channel-tag-profiles.js";
import { compareTagSupport, type TagClassification } from "./channel-tag-support.js";
import { assignmentSource, tagFixedPoint, type EffectAssignment, type EffectGrant, type EffectRule } from "./channel-tag-fixed-point.js";
import type { ChannelTagDecisionEvidence, DecisionCut } from "./channel-tag-gates.js";
import { withinTagRuleReach, type TagActor, type TagRule } from "./channel-tag-match.js";
import { rowObject, type AssignmentRecord, type ChannelTagPolicy } from "./channel-tag-policy.js";
import { isPersonId, nonempty, recordedTagActor, type PersonId } from "./channel-tag-store.js";
import { provedTagWorld } from "./channel-tag-world.js";

type Overlay = {
  before: AssignmentRecord | null;
  after: { v: 1; object: { kind: "channel"; id: string }; tag: string; writerOwner: PersonId; addedBy: TagActor; addedAt: number | null };
};
export type TagEffectAnalysis = { overlay: Overlay; before: TagFact[]; after: TagFact[]; classification: TagClassification; profiles: NonNullable<ReturnType<typeof closeTagProfiles>> };
type Rejection = "domain-unproved" | "rules-unproved" | "assignments-unproved" | "sources-unproved" | "non-read-effect"
  | "profiles-unproved" | "non-read-support-unproved" | "non-read-support-changed";

function readEffectRules(rules: readonly TagRule[], domain: ProvedTagDomain): EffectRule[] | undefined {
  const parsed: EffectRule[] = [];
  for (const rule of rules) {
    const { author, who } = rule;
    if (!author || !who || !domain.channels.includes(rule.target) || !domain.actions.some((action) => action === rule.action)) return undefined;
    const entry = domain.principals.get(actorKey(author));
    if (!entry
      || !rule.trustedOwners.every((owner) => isDeepStrictEqual(owner, entry.owner) || isDeepStrictEqual(owner, domain.spaceOwner))) return undefined;
    if ("id" in who) {
      const subject = domain.principals.get(actorKey(who));
      if (!subject || !withinTagRuleReach(rule, who, subject.owner, author, entry.owner, domain.spaceOwner)) return undefined;
    }
    if (rule.side === "object" && (domain.mode !== "OWNER CHOICE 6" || !domain.actions.includes("access")
      || !isDeepStrictEqual(entry.owner, domain.spaceOwner)
      || (!rule.forbid && rule.action !== "discover" && rule.action !== "read" && rule.action !== "post"))) return undefined;
    parsed.push({ ...rule, author, who });
  }
  return parsed;
}

function readEffectAssignments(policy: ChannelTagPolicy, domain: ProvedTagDomain, cut: DecisionCut, evidence: ChannelTagDecisionEvidence) {
  if (!policy.assignments || evidence.assignmentInventory(cut) !== true) return undefined;
  const rows: EffectAssignment[] = [];
  for (const row of policy.assignments) {
    const record = rowObject(row.record)!;
    const actor = recordedTagActor(record.addedBy);
    if (!actor || (record.writerOwner === undefined && evidence.historicalOwner(row, cut) !== true)) return undefined;
    const writer = domain.principals.get(actorKey(actor));
    if (!writer || !isDeepStrictEqual(writer.owner, row.owner)) return undefined;
    const { object } = row;
    const evaluated = object.kind === "channel" ? domain.channels.includes(object.id)
      : object.kind === "agent" ? domain.principals.has(actorKey({ kind: "agent", id: object.id }))
      : object.kind === "person" && domain.principals.has(actorKey({ kind: "person", id: object.id }));
    if (!evaluated) return undefined;
    rows.push({ object, owner: row.owner, tag: row.tag, writer: actor });
  }
  return rows;
}

function readEffectGrants(policy: ChannelTagPolicy, domain: ProvedTagDomain): EffectGrant[] | undefined {
  const { directGrants, baselineGrants, membershipGrants, managementGrants, modes } = policy;
  if (!directGrants || !baselineGrants || !membershipGrants || !managementGrants || modes?.length !== 1) return undefined;
  const mode = rowObject(modes[0]);
  if (!mode || mode.userAuthenticated !== true || mode.hiding !== false || Object.keys(mode).length !== 3) return undefined;
  const grants: EffectGrant[] = [];
  const ids = new Set<string>();
  const rows = [...baselineGrants, ...membershipGrants, ...managementGrants, ...directGrants];
  for (const [index, raw] of rows.entries()) {
    const row = rowObject(raw);
    const fact = readTagFact(row);
    if (!row || row.v !== 1 || Object.keys(row).length !== 6 || !fact || !domain.keys.has(tagFactKey(fact))
      || !nonempty(row.id) || ids.has(row.id) || !Array.isArray(row.requires)) return undefined;
    const requires: TagFact[] = [];
    for (const cap of row.requires as unknown[]) {
      if (!cap || typeof cap !== "object" || Object.keys(cap).length !== 3) return undefined;
      const read = readTagFact(cap as Record<string, unknown>);
      if (!read || !domain.keys.has(tagFactKey(read))) return undefined;
      requires.push(read);
    }
    ids.add(row.id);
    grants.push({ id: row.id, fact, requires, baseline: index < baselineGrants.length });
  }
  return grants;
}

export function analyzeChannelTagEffects(policy: ChannelTagPolicy, cut: DecisionCut, evidence: ChannelTagDecisionEvidence,
  domainInput: TagEffectDomain | null, rules: readonly TagRule[], owner: PersonId,
  captureOutside?: (ownerFacts: ReadonlySet<string>) => void,
): Rejection | TagEffectAnalysis {
  const domain = domainInput && readTagDomain(domainInput, cut);
  if (!domain) return "domain-unproved";
  const parsed = readEffectRules(rules, domain);
  if (!parsed) return "rules-unproved";
  const assignments = readEffectAssignments(policy, domain, cut, evidence);
  if (!assignments) return "assignments-unproved";
  const grants = readEffectGrants(policy, domain);
  if (!grants) return "sources-unproved";

  const keyIndex = assignments.findIndex((row) => row.object.kind === "channel" && row.object.id === cut.channel
    && row.tag === cut.tag && isDeepStrictEqual(row.owner, owner));
  const previous = keyIndex === -1 ? null : policy.assignments![keyIndex]!;
  const addedBy: TagActor = cut.writer.kind === "person" ? { kind: "person", id: cut.writer.id } : { kind: "agent", id: cut.writer.id };
  const object = { kind: "channel", id: cut.channel } as const;
  const overlay: Overlay = { before: previous, after: { v: 1, object, tag: cut.tag, writerOwner: owner, addedBy,
    addedAt: previous ? rowObject(previous.record)!.addedAt as number : null } };
  const prospective = [...assignments];
  prospective.splice(keyIndex === -1 ? prospective.length : keyIndex, keyIndex === -1 ? 0 : 1, { object, owner, tag: cut.tag, writer: addedBy });

  const before = (removed: ReadonlySet<string>) => tagFixedPoint(domain, parsed, grants, assignments, removed);
  const after = (removed: ReadonlySet<string>) => tagFixedPoint(domain, parsed, grants, prospective, removed);
  const left = before(new Set()), right = after(new Set());
  const nonRead = domain.facts.filter(({ action }) => action !== "read").map(tagFactKey);
  if (nonRead.some((key) => left.has(key) !== right.has(key))) return "non-read-effect";
  const classification = compareTagSupport(domain, grants, parsed, assignments, assignmentSource({ object, owner, tag: cut.tag, writer: addedBy }), before, after, left, right);
  if (typeof classification === "string") return classification;
  const sourceOwners = domainInput!.sourceOwners;
  if (!sourceOwners || Object.keys(sourceOwners).length !== grants.length || grants.some(({ id }) => !Object.hasOwn(sourceOwners, id)
    || !isPersonId(sourceOwners[id]) || !domain.principals.has(actorKey({ kind: "person", id: sourceOwners[id]! })))) return "sources-unproved";
  const ownerGrants = grants.filter(({ id, fact }) => fact.action === "discover" || isDeepStrictEqual(sourceOwners[id], owner));
  const ownerBefore = tagFixedPoint(domain, parsed, ownerGrants, assignments, new Set(), owner);
  const ownerAfter = tagFixedPoint(domain, parsed, ownerGrants, prospective, new Set(), owner);
  const profiles = closeTagProfiles(domain, domainInput!.profiles, classification, left, right, ownerBefore, ownerAfter);
  if (!profiles || !provedTagWorld(domainInput!, classification, profiles, domain.facts)) return "profiles-unproved";
  captureOutside?.(ownerAfter);
  return { classification, profiles, overlay, before: domain.facts.filter((fact) => left.has(tagFactKey(fact))),
    after: domain.facts.filter((fact) => right.has(tagFactKey(fact))) };
}
