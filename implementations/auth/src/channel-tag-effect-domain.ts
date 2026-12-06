import { isDeepStrictEqual } from "node:util";
import type { TagProfile } from "./channel-tag-profiles.js";
import type { DecisionCut } from "./channel-tag-gates.js";
import { isChannelTagName } from "./channel-tag-input.js";
import { isTagActor, type TagActor } from "./channel-tag-match.js";
import { isPersonId, type PersonId } from "./channel-tag-store.js";
import type { TagFiniteWorld } from "./channel-tag-world.js";

const supportedActions = ["read", "post", "access", "tags", "discover"] as const;
export type TagAction = typeof supportedActions[number];
export type TagFact = { principal: TagActor; channel: string; action: TagAction };
export type TagPrincipal = { actor: TagActor; owner: PersonId; live: boolean; parent: TagActor | null };
export type TagSourceRemoval = { source: string; kind?: "grant" | "rule" | "assignment"; member: PersonId;
  requires?: readonly TagFact[]; restriction?: "whole" | "narrowing-unproved" };

/** STAND-IN: complete finite policy, identity, scope, profile ceiling and non-read withdrawal evidence. */
export type TagEffectDomain = {
  position: number;
  world: TagFiniteWorld | null;
  spaceOwner: PersonId;
  principals: readonly TagPrincipal[];
  channels: readonly string[];
  actions: readonly TagAction[];
  ceilings: readonly TagFact[];
  mode: "subject-only" | "OWNER CHOICE 6" | "unproved";
  // Complete supported restrictions, with alternative current members and concrete prerequisites.
  // Null means the fragment's completeness or authorization is unproved; empty means all sources are fixed.
  removals: readonly TagSourceRemoval[] | null;
  sourceOwners?: Readonly<Record<string, PersonId>>;
  profiles?: readonly TagProfile[] | null;
};

// OWNER CHOICE 6: the private marked fixture permits controller admission and inherits ancestor forbids.
// Other draft alternatives remain unsupported until proved.
const allowMarkedAdmissionAndInheritance: boolean = true;

export const actorKey = (actor: TagActor) => JSON.stringify([actor.kind, actor.id]);
export const tagFactKey = (fact: TagFact) => JSON.stringify([actorKey(fact.principal), fact.channel, fact.action]);
export const isTagAction = (value: unknown): value is TagAction => supportedActions.some((action) => action === value);

export function readTagFact(row: Record<string, unknown> | undefined): TagFact | undefined {
  if (!row || !isTagActor(row.principal) || !isChannelTagName(row.channel) || !isTagAction(row.action)) return undefined;
  return { principal: row.principal, channel: row.channel, action: row.action };
}

export function readTagDomain(domain: TagEffectDomain, cut: DecisionCut) {
  if (domain.position !== cut.snapshot.revision || !isPersonId(domain.spaceOwner) || !Array.isArray(domain.principals)
    || !Array.isArray(domain.channels) || !Array.isArray(domain.actions) || !Array.isArray(domain.ceilings)
    || domain.ceilings.length > 256 || !domain.channels.every(isChannelTagName) || !domain.channels.includes(cut.channel) || !domain.actions.every(isTagAction)
    || !domain.actions.includes("read") || new Set(domain.channels).size !== domain.channels.length
    || new Set(domain.actions).size !== domain.actions.length || domain.principals.length * domain.channels.length * domain.actions.length > 256
    || !domain.principals.every((entry) => entry && isTagActor(entry.actor) && isPersonId(entry.owner) && typeof entry.live === "boolean"
      && (entry.parent === null || isTagActor(entry.parent)) && (entry.actor.kind === "agent" || isDeepStrictEqual(entry.actor.id, entry.owner)))) return undefined;
  if (domain.mode !== "subject-only" && (domain.mode !== "OWNER CHOICE 6" || !allowMarkedAdmissionAndInheritance)) return undefined;
  const principals = new Map(domain.principals.map((entry) => [actorKey(entry.actor), entry]));
  if (principals.size !== domain.principals.length || !principals.get(actorKey({ kind: "person", id: domain.spaceOwner }))?.live) return undefined;
  if (!domain.actions.includes("discover")) return undefined;
  const initiatingActor: TagActor = cut.writer.kind === "person" ? { kind: "person", id: cut.writer.id } : { kind: "agent", id: cut.writer.id };
  const acting = principals.get(actorKey(initiatingActor));
  if (!acting?.live || !isDeepStrictEqual(acting.owner, cut.writer.kind === "person" ? cut.writer.id : cut.writer.member)) return undefined;

  const ancestors = new Map<string, TagPrincipal[]>();
  for (const [key, principal] of principals) {
    const owner = principals.get(actorKey({ kind: "person", id: principal.owner }));
    if (!owner || (principal.parent !== null && (principal.actor.kind !== "agent" || domain.mode !== "OWNER CHOICE 6"))) return undefined;
    const path: TagPrincipal[] = [];
    const visited = new Set([key]);
    let node = principal;
    while (node.parent !== null) {
      const parent = actorKey(node.parent);
      const next = principals.get(parent);
      if (!next || visited.has(parent)) return undefined;
      visited.add(parent);
      path.push(next);
      node = next;
    }
    ancestors.set(key, path);
  }

  const facts = domain.principals.flatMap(({ actor }) => domain.channels.flatMap((channel) =>
    domain.actions.map((action) => ({ principal: actor, channel, action }))));
  const keys = new Set(facts.map(tagFactKey));
  const ceilings = new Set<string>();
  for (const raw of domain.ceilings) {
    const fact = readTagFact(raw);
    if (!fact || !keys.has(tagFactKey(fact)) || ceilings.has(tagFactKey(fact))) return undefined;
    ceilings.add(tagFactKey(fact));
  }
  return { principals, ancestors, facts, keys, ceilings, channels: domain.channels, actions: domain.actions,
    mode: domain.mode, removals: domain.removals, spaceOwner: domain.spaceOwner };
}

export type ProvedTagDomain = NonNullable<ReturnType<typeof readTagDomain>>;
