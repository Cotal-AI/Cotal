import { isDeepStrictEqual } from "node:util";
import { isChannelTagName, isChannelTagValue } from "./channel-tag-input.js";
import { rowObject } from "./channel-tag-policy.js";
import { isAgentId, isPersonId, type PersonId } from "./channel-tag-store.js";
import { boundedTagReference, isRuleId, type RuleIdentity } from "./channel-tag-terminal.js";

export type TagActor = { kind: "agent"; id: string } | { kind: "person"; id: PersonId };
type Subject = TagActor | { kind: "agents-of"; owner: PersonId } | { kind: "all-agents" } | { kind: "all-people" };
type Condition = string | { kind: "category-any" | "value-join"; category: string }
  | { kind: "value-prefix"; category: string; prefix: string };
export type TagRule = RuleIdentity & {
  action: string; side: "subject" | "object"; reach: "all-eligible" | "future-owner-agents";
  target: string; tags: Condition[]; except: Condition[]; trustedOwners: PersonId[]; forbid: boolean;
  author?: TagActor; who?: Subject; whoTags?: Condition[]; whoExcept?: Condition[];
};

export function isTagActor(value: unknown): value is TagActor {
  return value !== null && typeof value === "object" && "kind" in value && "id" in value && Object.keys(value).length === 2
    && (value.kind === "person" ? isPersonId(value.id) : value.kind === "agent" && isAgentId(value.id));
}

function isSubject(value: unknown): value is Subject {
  if (isTagActor(value)) return true;
  if (!value || typeof value !== "object" || !("kind" in value)) return false;
  if (value.kind === "agents-of") return "owner" in value && isPersonId(value.owner) && Object.keys(value).length === 2;
  return (value.kind === "all-agents" || value.kind === "all-people") && Object.keys(value).length === 1;
}

function isComponent(value: unknown): value is string {
  return isChannelTagValue(value) && !value.includes(":");
}

function isCondition(value: unknown): value is Condition {
  if (isChannelTagValue(value)) return true;
  if (!value || typeof value !== "object" || !("kind" in value) || !("category" in value) || !isComponent(value.category)) return false;
  if (value.kind === "value-prefix") return "prefix" in value && isComponent(value.prefix) && Object.keys(value).length === 3;
  return (value.kind === "category-any" || value.kind === "value-join") && Object.keys(value).length === 2;
}

function isConditions(value: unknown): value is Condition[] {
  if (!Array.isArray(value) || value.length > 16 || !value.every(isCondition)) return false;
  const keys = value.map((term) => typeof term === "string" ? term
    : JSON.stringify([term.kind, term.category, term.kind === "value-prefix" ? term.prefix : null]));
  return new Set(keys).size === keys.length;
}

export function readTagRule(id: string, record: string): TagRule | undefined {
  const row = rowObject(record);
  if (!row || row.v !== 1 || Object.keys(row).some((key) => ![
    "v", "incarnation", "action", "side", "reach", "target", "tags", "except", "trustedOwners", "forbid", "author", "who", "whoTags", "whoExcept",
  ].includes(key)) || (row.forbid !== undefined && typeof row.forbid !== "boolean")
    || !isRuleId(id) || !boundedTagReference(row.incarnation) || !boundedTagReference(row.action)
    || (row.side !== "subject" && row.side !== "object") || (row.reach !== "all-eligible" && row.reach !== "future-owner-agents")
    || !isChannelTagName(row.target) || !isConditions(row.tags) || !isConditions(row.except)
    || !Array.isArray(row.trustedOwners) || !row.trustedOwners.every(isPersonId)
    || (row.author !== undefined && !isTagActor(row.author)) || (row.who !== undefined && !isSubject(row.who))
    || (row.whoTags !== undefined && !isConditions(row.whoTags)) || (row.whoExcept !== undefined && !isConditions(row.whoExcept))) return undefined;
  const { incarnation, action, side, reach, target, tags, except, trustedOwners, author, who, whoTags, whoExcept } = row;
  return { id, incarnation, action, side, reach, target, tags, except, trustedOwners, forbid: row.forbid === true,
    ...(author === undefined ? {} : { author }), ...(who === undefined ? {} : { who }),
    ...(whoTags === undefined ? {} : { whoTags }), ...(whoExcept === undefined ? {} : { whoExcept }) };
}

export function trustsTagOwner(rule: TagRule, owner: PersonId): boolean {
  return rule.trustedOwners.some((trusted) => isDeepStrictEqual(trusted, owner));
}

function matchedValue(condition: Exclude<Condition, string>, tag: string): string | undefined {
  const [category, value] = tag.split(":");
  if (category !== condition.category || value === undefined) return undefined;
  return condition.kind !== "value-prefix" || value.startsWith(condition.prefix) ? value : undefined;
}

export function consultsChannelTag(rule: TagRule, channel: string, tag: string, owner: PersonId): boolean {
  if (rule.target !== channel || !trustsTagOwner(rule, owner)) return false;
  return [...rule.tags, ...rule.except].some((term) => typeof term === "string" ? term === tag : matchedValue(term, tag) !== undefined)
    || [...rule.whoTags ?? [], ...rule.whoExcept ?? []].some((term) => typeof term !== "string"
      && term.kind === "value-join" && matchedValue(term, tag) !== undefined);
}

export function matchesTagSubject(who: Subject, subject: TagActor, owner: PersonId): boolean {
  switch (who.kind) {
    case "agents-of": return subject.kind === "agent" && isDeepStrictEqual(who.owner, owner);
    case "all-agents": return subject.kind === "agent";
    case "all-people": return subject.kind === "person";
    default: return isDeepStrictEqual(who, subject);
  }
}

export function withinTagRuleReach(rule: Pick<TagRule, "side" | "reach">, actor: TagActor, owner: PersonId, author: TagActor,
  authorOwner: PersonId, spaceOwner: PersonId,
): boolean {
  if (rule.reach === "future-owner-agents") return actor.kind === "agent" && isDeepStrictEqual(owner, authorOwner);
  return rule.side === "object" || author.kind === "person" && isDeepStrictEqual(author.id, spaceOwner)
    || actor.kind === "agent" && isDeepStrictEqual(owner, authorOwner);
}

type Witness = { tag: string; owner: PersonId };
const joinIndividuallyTrustedOwners: boolean = true; // OWNER CHOICE 4

function matchesCondition(term: Condition, here: readonly Witness[], peer: readonly Witness[]): boolean {
  if (typeof term === "string") return here.some((row) => row.tag === term);
  if (term.kind !== "value-join") return here.some((row) => matchedValue(term, row.tag) !== undefined);
  const joinKey = (row: Witness) => {
    const value = matchedValue(term, row.tag);
    if (value === undefined) return undefined;
    return joinIndividuallyTrustedOwners ? value : JSON.stringify([value, row.owner]);
  };
  const keys = new Set(peer.map(joinKey));
  keys.delete(undefined);
  return here.some((row) => keys.has(joinKey(row)));
}

export function matchesRuleTags(rule: TagRule, object: readonly Witness[], subject: readonly Witness[],
  eligibleObject: readonly Witness[], eligibleSubject: readonly Witness[],
): boolean {
  return !rule.except.some((term) => matchesCondition(term, object, subject))
    && !(rule.whoExcept ?? []).some((term) => matchesCondition(term, subject, object))
    && rule.tags.every((term) => matchesCondition(term, eligibleObject, eligibleSubject))
    && (rule.whoTags ?? []).every((term) => matchesCondition(term, eligibleSubject, eligibleObject));
}
