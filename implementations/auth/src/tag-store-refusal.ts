import type { EpErrorDetail } from "@cotal-ai/core";

export type TagRefusal = { clause: "15.1" | "15.2"; code: string; reason: string; ruleId?: string };
export type TagBlocker = { id: string; readable: boolean };
export type TagRefusalReply = {
  v: 1;
  ok: false;
  error: { code: string; message: string; outcome: "not-executed"; details: EpErrorDetail[] };
};

/** SPEC 15.2: name one blocking rule the editor may read; if none, say a rule the editor cannot see uses the tag. */
export function blockedRefusal(blockers: readonly TagBlocker[]): TagRefusal {
  const ruleId = blockers.filter(b => b.readable).map(b => b.id).sort()[0];
  if (ruleId === undefined)
    return { clause: "15.2", code: "permission-denied", reason: "a rule you cannot see uses this tag; ask a space owner" };
  return { clause: "15.2", code: "permission-denied", reason: `tag edit blocked by rule ${ruleId}`, ruleId };
}

/** One `ai.cotal.access.refused` entry for each subsection that refused, in order of first appearance. */
export function tagRefusalReply(refusals: readonly TagRefusal[]): TagRefusalReply {
  const clauses = [...new Set(refusals.map(r => r.clause))];
  const details: EpErrorDetail[] = clauses.map(clause => ({ kind: "ai.cotal.access.refused", clause }));
  for (const { ruleId } of refusals) if (ruleId !== undefined) details.push({ kind: "ai.cotal.access.tag-edit-rule", ruleId });
  const code = clauses.includes("15.2") ? "permission-denied" : refusals[0]!.code;
  return { v: 1, ok: false, error: { code, message: `Nothing was stored: ${refusals.map(r => r.reason).join("; ")}`, outcome: "not-executed", details } };
}
