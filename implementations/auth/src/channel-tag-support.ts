import { isDeepStrictEqual } from "node:util";
import { actorKey, readTagFact, tagFactKey, type ProvedTagDomain, type TagFact } from "./channel-tag-effect-domain.js";
import type { EffectGrant } from "./channel-tag-fixed-point.js";
import { isPersonId, nonempty } from "./channel-tag-store.js";

type Closure = (removed: ReadonlySet<string>) => ReadonlySet<string>;
export type TagClassification = {
  kind: "neutral" | "gain" | "support-addition" | "withdrawal-only" | "mixed";
  gains: TagFact[]; losses: TagFact[]; addedSupport: TagFact[]; lostSupport: TagFact[]; mixedHold: boolean;
};

function readRemovals(domain: ProvedTagDomain, grants: readonly EffectGrant[]) {
  if (!Array.isArray(domain.removals) || domain.removals.length > 8) return undefined;
  const sources = new Map<string, { id: string; requires: string[] }>();
  for (const removal of domain.removals) {
    if (!removal || !nonempty(removal.source) || !isPersonId(removal.member) || sources.has(removal.source)
      || !domain.principals.get(actorKey({ kind: "person", id: removal.member }))?.live) return undefined;
    const grant = grants.find(({ id }) => id === removal.source);
    if (!grant || (grant.baseline && !isDeepStrictEqual(removal.member, domain.spaceOwner))) return undefined;
    const requires: string[] = [];
    if (removal.requires !== undefined) {
      if (!Array.isArray(removal.requires) || removal.requires.length > domain.keys.size) return undefined;
      for (const raw of removal.requires) {
        const fact = readTagFact(raw);
        if (!fact || !domain.keys.has(tagFactKey(fact))) return undefined;
        requires.push(tagFactKey(fact));
      }
    }
    sources.set(removal.source, { id: removal.source, requires });
  }
  return [...sources.values()];
}

export function compareTagSupport(domain: ProvedTagDomain, grants: readonly EffectGrant[], before: Closure, after: Closure,
  initialLeft: ReadonlySet<string>, initialRight: ReadonlySet<string>,
): TagClassification | "non-read-support-unproved" | "non-read-support-changed" {
  const sources = readRemovals(domain, grants);
  if (!sources) return "non-read-support-unproved";
  const added = new Set<string>(), lost = new Set<string>();
  const queue = [0], visited = new Set(queue);
  for (let index = 0; index < queue.length; index++) {
    const mask = queue[index]!;
    const removed = new Set(sources.filter((_, bit) => mask & (1 << bit)).map(({ id }) => id));
    const left = mask === 0 ? initialLeft : before(removed);
    const right = mask === 0 ? initialRight : after(removed);
    for (const fact of domain.facts) {
      const key = tagFactKey(fact);
      if (left.has(key) === right.has(key)) continue;
      if (fact.action !== "read") return "non-read-support-changed";
      if (initialLeft.has(key) && initialRight.has(key)) (right.has(key) ? added : lost).add(key);
    }
    for (const [bit, source] of sources.entries()) {
      const next = mask | (1 << bit);
      if (visited.has(next) || !source.requires.every((key) => left.has(key) && right.has(key))) continue;
      visited.add(next);
      queue.push(next);
    }
  }
  const reads = domain.facts.filter(({ action }) => action === "read");
  const gains = reads.filter((fact) => initialRight.has(tagFactKey(fact)) && !initialLeft.has(tagFactKey(fact)));
  const losses = reads.filter((fact) => initialLeft.has(tagFactKey(fact)) && !initialRight.has(tagFactKey(fact)));
  const addedSupport = reads.filter((fact) => added.has(tagFactKey(fact)));
  const lostSupport = reads.filter((fact) => lost.has(tagFactKey(fact)));
  const mixedHold = losses.length > 0 && (gains.length > 0 || addedSupport.length > 0);
  const kind = mixedHold ? "mixed" : gains.length ? "gain" : addedSupport.length ? "support-addition"
    : losses.length || lostSupport.length ? "withdrawal-only" : "neutral";
  return { kind, gains, losses, addedSupport, lostSupport, mixedHold };
}
