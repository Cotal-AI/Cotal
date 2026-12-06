import { isDeepStrictEqual } from "node:util";
import { tagFactKey, type TagFact } from "./channel-tag-effect-domain.js";
import type { TagEffectAnalysis } from "./channel-tag-effects.js";
import type { DecisionCut } from "./channel-tag-gates.js";
import { boundedTagReference } from "./channel-tag-terminal.js";

export type TagPrerequisiteGenerations = { authority: string | null; sources: string | null; effect: string | null };
export type TagControl = { kind: "close" | "hold"; profile: string | null; lineage: string | null;
  placement: string; generation: string; rights: readonly TagFact[] };
export type TagControlOwner = { space: string; key: string; attempt: string; owner: string; fence: number };

/** STAND-IN: attest non-repeating generations and operate only on the exact registered controls. */
export interface TagGate6Authority {
  generations(cut: DecisionCut): TagPrerequisiteGenerations;
  // Acquire follows registered intent, and cannot install after its owner is fenced.
  register(operation: TagControlOwner, intents: readonly TagControl[]): Promise<boolean>;
  acquire(operation: TagControlOwner, intent: TagControl): Promise<boolean>;
  inspect(cut: DecisionCut, intent: TagControl): { generation: string | null; owner: TagControlOwner | "absent" | null };
  // Retire only this owner; reopen only where current policy and all other controls permit it.
  retire(operation: TagControlOwner, intent: TagControl, fence: number): Promise<void>;
}

export function tagWithdrawalControls(analysis: TagEffectAnalysis, policyReadGeneration: string): TagControl[] {
  const { losses } = analysis.classification;
  const controls: TagControl[] = [];
  if (losses.length) controls.push({ kind: "close", profile: null, lineage: null, placement: "policy-reader",
    generation: policyReadGeneration, rights: losses });
  for (const profile of analysis.profiles) {
    const lost = new Set(profile.lost.map(tagFactKey));
    for (const path of profile.paths!) {
      const rights = path.rows.filter(({ fact }) => lost.has(tagFactKey(fact))).map(({ fact }) => fact);
      if (rights.length) controls.push({ kind: "close", profile: profile.id, lineage: profile.lineage,
        placement: path.placement, generation: path.generation, rights });
    }
  }
  return controls;
}

export async function acquireTagControls(authority: TagGate6Authority, operation: TagControlOwner, intents: readonly TagControl[]) {
  if (!intents.length) return true;
  if (!await authority.register(operation, intents)) return false;
  for (const intent of intents) {
    if (!await authority.acquire(operation, intent)) return false;
  }
  return true;
}

export function inspectTagControls(authority: TagGate6Authority, operation: TagControlOwner, intents: readonly TagControl[], cut: DecisionCut) {
  let changed = false, missing = false;
  const owned: TagControl[] = [];
  for (const intent of intents) {
    const { owner, generation } = authority.inspect(cut, intent);
    const matchingOwner = isDeepStrictEqual(owner, operation);
    if (matchingOwner) owned.push(intent);
    if (boundedTagReference(generation) && generation !== intent.generation) changed = true;
    if (!matchingOwner || !boundedTagReference(generation)) missing = true;
  }
  return { changed, missing, owned };
}
