/** What the question before removing a space says, and what its answer sends. */
import { REMOVAL_QUESTION as copy } from "./surface-copy";
import { agentLabel, spaceOf } from "./logout-review";
import type { ReviewedDisconnect } from "./model";

export type DisconnectReview = ReturnType<typeof spaceOf> & { custody?: string };

export function readDisconnectReview(value: unknown, space: string): DisconnectReview {
  const invalid = () => new Error("Cotal couldn't read which agents stop. Nothing was stopped or removed.");
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  const { kind, custody, ...row } = value as Record<string, unknown>;
  if (kind !== "service-disconnect-review" || row.space !== space) throw invalid();
  if (custody !== undefined && (typeof custody !== "string" || !/^[0-9a-f]{64}$/.test(custody))) throw invalid();
  try { return { ...spaceOf(row, new Set()), ...(custody === undefined ? {} : { custody }) }; }
  catch { throw invalid(); }
}

export function reviewedDisconnect(review: DisconnectReview): ReviewedDisconnect {
  return { agents: review.agents?.map(agent => agent.id) ?? null };
}

export function disconnectAgentsCopy(review: DisconnectReview): string {
  if (review.agents === null) return copy.unknown;
  if (!review.agents.length) return copy.none;
  const names = review.agents.map(agentLabel);
  const list = new Intl.ListFormat("en", { type: "conjunction" }).format(names);
  return `This stops ${names.length} running agent${names.length === 1 ? "" : "s"}: ${list}.`;
}
