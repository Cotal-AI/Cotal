import { isDeepStrictEqual } from "node:util";
import { tagFactKey, type TagFact } from "./channel-tag-effect-domain.js";
import type { TagEffectAnalysis } from "./channel-tag-effects.js";
import type { DecisionCut } from "./channel-tag-gates.js";
import { boundedTagReference } from "./channel-tag-terminal.js";

export type TagPrerequisiteGenerations = { authority: string | null; sources: string | null; effect: string | null };
export type TagControl = { kind: "close" | "hold"; profile: string | null; lineage: string | null;
  placement: string; generation: string; rights: readonly TagFact[] };
export type TagControlOwner = { space: string; key: string; attempt: string; owner: string; fence: number };
type TagPathCoordinate = Pick<TagControl, "profile" | "placement">;

/** STAND-IN: attest non-repeating generations and operate only on the exact registered controls. */
export interface TagGate6Authority {
  generations(cut: DecisionCut): TagPrerequisiteGenerations;
  // Acquire follows registered intent, and cannot install after its owner is fenced.
  register(operation: TagControlOwner, intents: readonly TagControl[]): Promise<boolean>;
  acquire(operation: TagControlOwner, intent: TagControl): Promise<boolean>;
  /** STAND-IN: close only this attempt so none of its controls or acquisitions can return. */
  close(space: string, key: string, attempt: string): Promise<boolean>;
  beforeRevalidate?(cut: DecisionCut): Promise<void>;
  pathGeneration(cut: DecisionCut, path: TagPathCoordinate): { generation: string | null; lineage: string | null | undefined };
  inspect(cut: DecisionCut, intent: TagControl): { generation: string | null; owner: TagControlOwner | "absent" | null };
  intents(space: string, key: string, attempt: string): Promise<{ operation: TagControlOwner; intents: readonly TagControl[] } | "absent" | null>;
  // Retire only this owner; reopen only where current policy and all other controls permit it.
  retire(operation: TagControlOwner, intent: TagControl, fence: number): Promise<void>;
}

export function tagControls(analysis: TagEffectAnalysis, policyReadGeneration: string): TagControl[] {
  const { losses, gains, addedSupport, mixedHold } = analysis.classification;
  const closes: TagControl[] = [], holds: TagControl[] = [];
  const policyReader = { profile: null, lineage: null, placement: "policy-reader", generation: policyReadGeneration };
  if (losses.length) closes.push({ ...policyReader, kind: "close", rights: losses });
  const newCoverage = mixedHold ? [...gains, ...addedSupport] : [];
  if (newCoverage.length) holds.push({ ...policyReader, kind: "hold", rights: newCoverage });
  const gained = new Set(newCoverage.map(tagFactKey));
  for (const profile of analysis.profiles) {
    const lost = new Set(profile.lost.map(tagFactKey));
    for (const path of profile.paths!) {
      const coordinate = { profile: profile.id, lineage: profile.lineage, placement: path.placement, generation: path.generation };
      const withdrawn = path.rows.filter(({ fact }) => lost.has(tagFactKey(fact))).map(({ fact }) => fact);
      const held = path.rows.filter(({ fact }) => gained.has(tagFactKey(fact))).map(({ fact }) => fact);
      if (withdrawn.length) closes.push({ ...coordinate, kind: "close", rights: withdrawn });
      if (held.length) holds.push({ ...coordinate, kind: "hold", rights: held });
    }
  }
  return [...closes, ...holds];
}

export async function acquireTagControls(authority: TagGate6Authority, operation: TagControlOwner, intents: readonly TagControl[],
  currentOwner: () => string | null,
) {
  if (!intents.length) return true;
  if (!await authority.register(operation, intents)) return false;
  for (const intent of intents) {
    if (currentOwner() !== operation.owner) return false;
    if (!await authority.acquire(operation, intent)) return false;
  }
  return true;
}

export function inspectTagControls(authority: TagGate6Authority, operation: TagControlOwner, intents: readonly TagControl[], cut: DecisionCut) {
  let changed = false, missing = false, unexplained = false;
  const owned: TagControl[] = [], proved: TagControl[] = [];
  for (const intent of intents) {
    const { owner, generation } = authority.inspect(cut, intent);
    const matchingOwner = isDeepStrictEqual(owner, operation);
    if (owner === null) unexplained = true;
    if (matchingOwner) owned.push(intent);
    if (matchingOwner && boundedTagReference(generation) && generation === intent.generation) proved.push(intent);
    if (boundedTagReference(generation) && generation !== intent.generation) changed = true;
    if (!matchingOwner || !boundedTagReference(generation)) missing = true;
  }
  return { changed, missing, unexplained, owned, proved };
}

export function revalidateTagPaths(authority: TagGate6Authority, cut: DecisionCut, analysis: TagEffectAnalysis, controls: readonly TagControl[]) {
  let changed = false, missing = false;
  const controlled = new Set(controls.map(({ profile, placement }) => JSON.stringify([profile, placement])));
  // Loss-only closes already prove their controlling generations; native successor evidence is downstream.
  if (analysis.classification.kind === "withdrawal-only") return { changed, missing };
  for (const profile of analysis.profiles) {
    if (!profile.affected) continue;
    for (const path of profile.paths!) {
      const { placement } = path;
      if (controlled.has(JSON.stringify([profile.id, placement]))) continue;
      const observed = authority.pathGeneration(cut, { profile: profile.id, placement });
      const generationProved = boundedTagReference(observed.generation);
      const lineageProved = observed.lineage === null || boundedTagReference(observed.lineage);
      if (generationProved && observed.generation !== path.generation || lineageProved && observed.lineage !== profile.lineage) changed = true;
      if (!generationProved || !lineageProved) missing = true;
    }
  }
  return { changed, missing };
}
