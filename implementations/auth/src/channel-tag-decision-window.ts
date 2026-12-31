import { isDeepStrictEqual } from "node:util";
import type { DecisionCut } from "./channel-tag-gates.js";
import { isCount } from "./channel-tag-credential-fit.js";
import { isTagPolicyRevision } from "./channel-tag-input.js";
import { rowObject } from "./channel-tag-policy.js";

export type TagWindowLedger = {
  revision: string; start: number; end: number; spent: number; carry: number; unresolved: boolean;
  activeBeforeEdit?: { revision: string; start: number; end: number; spent: number; carry: number };
};

// OWNER CHOICE 3: duration edits preserve active carry/spend once; the edit is not a rollover.
const preserveActiveOnDurationEdit: boolean = true;

export function readTagWindow(rows: readonly string[] | null, cut: DecisionCut, ledger: TagWindowLedger | null, kind: "member" | "outside") {
  if (!rows || rows.length > 256 || !ledger || ledger.unresolved !== false || !isCount(ledger.spent) || !isCount(ledger.carry)
    || !isCount(ledger.spent + ledger.carry) || kind === "outside" && (ledger.carry !== 0 || ledger.activeBeforeEdit !== undefined)) return undefined;
  const member = cut.writer.kind === "person" ? cut.writer.id : cut.writer.member;
  const matching = rows.map(rowObject).filter((row) => row?.kind === kind && (kind === "outside" || isDeepStrictEqual(row.member, member)));
  if (matching.length !== 1) return undefined;
  const schedule = matching[0]!;
  const { revision, anchor, duration, limit, changedAt, previousRevision, previousDuration, previousAnchor } = schedule;
  const now = Math.floor(cut.snapshot.head.now! / 1000);
  if (!isTagPolicyRevision(revision) || !isCount(anchor) || anchor > now || !isCount(duration) || !duration || !isCount(limit)) return undefined;
  const start = now - (now - anchor) % duration, end = start + duration;
  if (!isCount(end) || ledger.revision !== revision || ledger.start !== start || ledger.end !== end) return undefined;
  const edited = changedAt !== undefined || previousRevision !== undefined || previousDuration !== undefined || previousAnchor !== undefined;
  let spent = ledger.spent, carry = ledger.carry;
  if (edited) {
    if (!isCount(changedAt) || changedAt > now || changedAt < anchor || !isTagPolicyRevision(previousRevision) || previousRevision === revision
      || !isCount(previousAnchor) || previousAnchor > changedAt || !isCount(previousDuration) || !previousDuration
      || (anchor === previousAnchor && duration === previousDuration)) return undefined;
    const prior = ledger.activeBeforeEdit;
    if (kind === "member" && changedAt >= start && preserveActiveOnDurationEdit) {
      const oldStart = changedAt - (changedAt - previousAnchor) % previousDuration;
      if (!prior || prior.revision !== previousRevision || prior.start !== oldStart || prior.end !== oldStart + previousDuration
        || !isCount(prior.spent) || !isCount(prior.carry) || carry !== 0) return undefined;
      spent += prior.spent;
      carry = prior.carry;
    } else if (prior !== undefined) return undefined;
  } else if (ledger.activeBeforeEdit !== undefined) return undefined;
  if (!isCount(spent + carry)) return undefined;
  return { revision, start, end, limit, spent, carry };
}
