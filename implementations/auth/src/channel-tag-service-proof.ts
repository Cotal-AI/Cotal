import { isCount } from "./channel-tag-credential-fit.js";
import { boundedTagReference } from "./channel-tag-terminal.js";

export type TagAttempt = { lineage: string; due: number };
export type TagServiceProof = {
  outstanding: readonly TagAttempt[];
  windows: readonly { at: number; units: number; spent: number; reserved: number }[];
  offline: readonly { placement: string; eligibleLineages: readonly string[]; maxConcurrent: number; units: number }[];
};

export function tagServiceSuffices(proof: TagServiceProof | null, now: number, newAttempts: readonly TagAttempt[],
  nextConnect: ReadonlyMap<string, Set<string>>,
): boolean {
  if (!proof || !Array.isArray(proof.outstanding) || proof.outstanding.length > 256 || !Array.isArray(proof.windows)
    || proof.windows.length > 256 || !Array.isArray(proof.offline) || proof.offline.length !== nextConnect.size) return false;
  const attempts = new Map<string, number>();
  for (const { lineage, due } of proof.outstanding) {
    if (!boundedTagReference(lineage) || !isCount(due) || attempts.has(lineage)) return false;
    attempts.set(lineage, due);
  }
  for (const { lineage, due } of newAttempts) attempts.set(lineage, Math.min(attempts.get(lineage) ?? due, due));
  let last = -1;
  for (const window of proof.windows) {
    if (!window || !isCount(window.at) || window.at <= last || !isCount(window.units) || window.units > 65536
      || !isCount(window.spent) || !isCount(window.reserved) || window.spent + window.reserved > window.units) return false;
    last = window.at;
  }
  const dueOrder = [...attempts.values()].sort((a, b) => a - b);
  for (const [index, due] of dueOrder.entries()) {
    if (due < now && index + 1 < dueOrder.length) continue;
    const units = proof.windows.reduce((sum, window) => sum + (window.at < now || due >= now && window.at > due
      ? 0 : window.units - window.spent - window.reserved), 0);
    if (units < index + 1) return false;
  }
  const placements = new Set<string>();
  for (const row of proof.offline) {
    if (!row || placements.has(row.placement) || !Array.isArray(row.eligibleLineages)) return false;
    const required = nextConnect.get(row.placement);
    if (!required || row.eligibleLineages.length !== required.size || new Set(row.eligibleLineages).size !== required.size
      || row.eligibleLineages.some((lineage: string) => !required.has(lineage)) || !isCount(row.maxConcurrent)
      || row.maxConcurrent > required.size || row.maxConcurrent === 0 || !isCount(row.units) || row.units < row.maxConcurrent) return false;
    placements.add(row.placement);
  }
  return true;
}
