import { isDeepStrictEqual } from "node:util";
import { actorKey, readTagDomain, readTagFact, tagFactKey, type ProvedTagDomain, type TagEffectDomain, type TagFact } from "./channel-tag-effect-domain.js";
import { tagFixedPoint, type EffectAssignment, type EffectGrant, type EffectRule } from "./channel-tag-fixed-point.js";
import type { ChannelTagDecisionEvidence, DecisionCut } from "./channel-tag-gates.js";
import { isTagActor, withinTagRuleReach, type TagActor, type TagRule } from "./channel-tag-match.js";
import { rowObject, type AssignmentRecord, type ChannelTagPolicy } from "./channel-tag-policy.js";
import { isPersonId, nonempty, type PersonId } from "./channel-tag-store.js";

type Overlay = {
  before: AssignmentRecord | null;
  after: { v: 1; object: { kind: "channel"; id: string }; tag: string; writerOwner: PersonId; addedBy: TagActor; addedAt: number | null };
};
type TagEffectAnalysis = { overlay: Overlay; before: TagFact[]; after: TagFact[] };
type Rejection = "domain-unproved" | "rules-unproved" | "assignments-unproved" | "sources-unproved" | "non-read-effect"
  | "non-read-support-unproved" | "non-read-support-changed";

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
    if (!isTagActor(record.addedBy) || (record.writerOwner === undefined && evidence.historicalOwner(row, cut) !== true)) return undefined;
    const writer = domain.principals.get(actorKey(record.addedBy));
    if (!writer || !isDeepStrictEqual(writer.owner, row.owner)) return undefined;
    if (row.object.kind === "channel" ? !domain.channels.includes(row.object.id)
      : !domain.principals.has(actorKey({ kind: "agent", id: row.object.id }))) return undefined;
    rows.push({ object: row.object, owner: row.owner, tag: row.tag, writer: record.addedBy });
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

function verifyNonReadSupport(domain: ProvedTagDomain, nonRead: readonly string[], grants: readonly EffectGrant[],
  before: (removed: ReadonlySet<string>) => ReadonlySet<string>, after: (removed: ReadonlySet<string>) => ReadonlySet<string>,
): Rejection | undefined {
  if (nonRead.length === 0) return undefined;
  const removals = domain.removals;
  if (!Array.isArray(removals) || removals.length > 8) return "non-read-support-unproved";
  const sources: string[] = [];
  for (const removal of removals as NonNullable<ProvedTagDomain["removals"]>) {
    if (!removal || !nonempty(removal.source) || !isPersonId(removal.member) || sources.includes(removal.source)
      || !domain.principals.get(actorKey({ kind: "person", id: removal.member }))?.live) return "non-read-support-unproved";
    const grant = grants.find(({ id }) => id === removal.source);
    if (!grant || (grant.baseline && !isDeepStrictEqual(removal.member, domain.spaceOwner))) return "non-read-support-unproved";
    sources.push(grant.id);
  }
  // This bounded fragment attests unconditional removals only. Every subset is common and reachable.
  for (let mask = 1; mask < 2 ** sources.length; mask++) {
    const removed = new Set<string>(sources.filter((_, bit) => mask & (1 << bit)));
    const left = before(removed), right = after(removed);
    if (nonRead.some((key) => left.has(key) !== right.has(key))) return "non-read-support-changed";
  }
  return undefined;
}

export function analyzeChannelTagEffects(policy: ChannelTagPolicy, cut: DecisionCut, evidence: ChannelTagDecisionEvidence,
  domainInput: TagEffectDomain | null, rules: readonly TagRule[], owner: PersonId,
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
  const rejection = verifyNonReadSupport(domain, nonRead, grants, before, after);
  return rejection ?? { overlay, before: domain.facts.filter((fact) => left.has(tagFactKey(fact))),
    after: domain.facts.filter((fact) => right.has(tagFactKey(fact))) };
}
