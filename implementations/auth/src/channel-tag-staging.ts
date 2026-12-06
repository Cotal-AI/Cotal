import type { DecisionCut } from "./channel-tag-gates.js";

export type TagPrerequisiteGenerations = { authority: string | null; sources: string | null; effect: string | null };

/** STAND-IN: generations never repeat after an ordered change or lapse of a required input. */
export interface TagGate6Authority {
  generations(cut: DecisionCut): TagPrerequisiteGenerations;
}
