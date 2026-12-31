import type { TagEffectDomain, TagFact } from "./channel-tag-effect-domain.js";
import { actorKey, tagFactKey } from "./channel-tag-effect-domain.js";
import type { TagPath } from "./channel-tag-paths.js";
import type { TagProfile } from "./channel-tag-profiles.js";
import type { TagClassification } from "./channel-tag-support.js";
import { boundedTagReference } from "./channel-tag-terminal.js";

/** STAND-IN: affirmative census at the actual selection position, including empty partitions. */
export type TagFiniteWorld = {
  position: number;
  policy: "all-retained-inputs";
  withdrawals: "whole-only-complete" | "narrowing-immaterial";
  // The policy reader serves retained-only reads directly. Other release paths are in the census.
  policyReadPath: { generation: string; controlled: boolean | null };
  profiles: readonly { id: string; state: TagProfile["state"];
    paths: readonly Pick<TagPath, "placement" | "generation" | "kind">[] }[];
  nativeScope: "complete-concrete" | "no-applicable-native-paths";
};

export function provedTagWorld(input: TagEffectDomain, classification: TagClassification,
  profiles: readonly TagProfile[], allFacts: readonly TagFact[],
): boolean {
  const { world } = input;
  if (!world || world.position !== input.position || world.policy !== "all-retained-inputs"
    || !["whole-only-complete", "narrowing-immaterial"].includes(world.withdrawals)
    || !world.policyReadPath || !boundedTagReference(world.policyReadPath.generation)
    || !Array.isArray(world.profiles) || world.profiles.length !== profiles.length) return false;
  if ((classification.losses.length || classification.mixedHold) && world.policyReadPath.controlled !== true) return false;
  // The policy reader covers the concrete fact universe; the profile census can add native or
  // separately controlled release paths but cannot silently remove any fact from that universe.
  const facts = new Set(allFacts.map(tagFactKey));
  const census = new Map(world.profiles.map((profile) => [profile?.id, profile]));
  let native = false;
  for (const profile of profiles) {
    const attested = census.get(profile.id);
    if (!attested || attested.state !== profile.state || !Array.isArray(attested.paths)
      || attested.paths.length !== profile.paths!.length) return false;
    const actualPaths = new Map(profile.paths!.map((path) => [path.placement, path]));
    const seen = new Set<string>();
    for (const path of attested.paths) {
      if (!path || seen.has(path.placement)) return false;
      const actual = actualPaths.get(path.placement);
      if (!actual || actual.generation !== path.generation || actual.kind !== path.kind) return false;
      seen.add(path.placement);
      native ||= path.kind === "native";
    }
    if (profile.ceiling.some((fact) => actorKey(fact.principal) !== actorKey(profile.principal) || !facts.has(tagFactKey(fact)))) return false;
  }
  return world.nativeScope === "complete-concrete" || world.nativeScope === "no-applicable-native-paths" && !native;
}
