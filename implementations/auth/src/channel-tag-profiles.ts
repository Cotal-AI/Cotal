import { actorKey, readTagFact, tagFactKey, type ProvedTagDomain, type TagFact } from "./channel-tag-effect-domain.js";
import { isTagActor, type TagActor } from "./channel-tag-match.js";
import { boundedTagReference } from "./channel-tag-terminal.js";
import { closeTagPaths, type TagPath, type TagAcceptedBlock } from "./channel-tag-paths.js";
import type { TagClassification } from "./channel-tag-support.js";

/** STAND-IN: complete independently authenticated profile, placement and accepted-block inventory. */
export type TagProfile = {
  id: string; principal: TagActor; state: "current" | "offline" | "obtainable";
  lineage: string | null; placements: readonly string[]; ceiling: readonly TagFact[];
  accepted: readonly TagFact[] | null; controlled: boolean | null;
  paths?: readonly TagPath[]; acceptedBlock?: TagAcceptedBlock | null;
};

function profileFacts(raw: readonly TagFact[], profile: TagProfile, domain: ProvedTagDomain) {
  if (!Array.isArray(raw) || raw.length > domain.keys.size) return undefined;
  const keys = new Set<string>();
  for (const row of raw) {
    const fact = readTagFact(row);
    if (!fact || actorKey(fact.principal) !== actorKey(profile.principal) || !domain.keys.has(tagFactKey(fact))
      || keys.has(tagFactKey(fact))) return undefined;
    keys.add(tagFactKey(fact));
  }
  return keys;
}

export function closeTagProfiles(domain: ProvedTagDomain, input: readonly TagProfile[] | null | undefined,
  classification: TagClassification, left: ReadonlySet<string>, right: ReadonlySet<string>,
  ownerBefore: ReadonlySet<string>, ownerAfter: ReadonlySet<string>,
) {
  if (!Array.isArray(input) || input.length > 64) return undefined;
  const ids = new Set<string>(), lineages = new Set<string>();
  const output = [];
  for (const profile of input as readonly TagProfile[]) {
    if (!profile || !boundedTagReference(profile.id) || ids.has(profile.id) || !isTagActor(profile.principal)
      || !domain.principals.has(actorKey(profile.principal)) || !["current", "offline", "obtainable"].includes(profile.state)
      || (profile.state === "obtainable" ? profile.lineage !== null : !boundedTagReference(profile.lineage))
      || !Array.isArray(profile.placements) || profile.placements.length === 0 || profile.placements.length > 16
      || !profile.placements.every(boundedTagReference) || new Set(profile.placements).size !== profile.placements.length) return undefined;
    ids.add(profile.id);
    if (profile.lineage !== null) {
      if (lineages.has(profile.lineage)) return undefined;
      lineages.add(profile.lineage);
    }
    const ceiling = profileFacts(profile.ceiling, profile, domain);
    const accepted = profile.accepted === null ? undefined : profileFacts(profile.accepted, profile, domain);
    if (!ceiling || !accepted || [...accepted].some((key) => !ceiling.has(key)) || (profile.state === "obtainable" && accepted.size)) return undefined;
    const before = domain.facts.filter((fact) => ceiling.has(tagFactKey(fact)) && left.has(tagFactKey(fact)));
    const after = domain.facts.filter((fact) => ceiling.has(tagFactKey(fact)) && right.has(tagFactKey(fact)));
    const gained = after.filter((fact) => !left.has(tagFactKey(fact)));
    const lost = before.filter((fact) => !right.has(tagFactKey(fact)));
    const held = after.filter((fact) => accepted.has(tagFactKey(fact)));
    const outsideBefore = before.filter((fact) => accepted.has(tagFactKey(fact)) && !ownerBefore.has(tagFactKey(fact)));
    const outsideAfter = held.filter((fact) => !ownerAfter.has(tagFactKey(fact)));
    const attributionChanged = outsideBefore.length !== outsideAfter.length || outsideBefore.some((fact) => !outsideAfter.includes(fact));
    const affected = attributionChanged || gained.length > 0 || lost.length > 0 || [...classification.addedSupport, ...classification.lostSupport]
      .some((fact) => ceiling.has(tagFactKey(fact)));
    if ((lost.length || classification.mixedHold && gained.length) && profile.controlled !== true) return undefined;
    const paths = closeTagPaths(profile, classification, ceiling, accepted, gained, lost);
    if (!paths) return undefined;
    output.push({ ...profile, before, after, gained, lost, held, affected, outsideBefore, outsideAfter, ...paths });
  }
  return output;
}

export type ClosedTagProfile = NonNullable<ReturnType<typeof closeTagProfiles>>[number];
