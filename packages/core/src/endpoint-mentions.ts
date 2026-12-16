// Mention targeting, wake-check seam, and delivery-reason header constants shared by the
// publisher, fan-out writer, catch-up writer, trusted reader, and DLV consumers.
import { parsePrincipalKey } from "./subjects.js";
import type { CotalMessage } from "./types.js";

/** Maximum number of mention targets accepted on one channel post. */
export const MENTION_TARGETS_MAX = 32;

/** Header written only by the trusted delivery daemon on DLV frames to state why the copy arrived. */
export const DELIVERY_REASON_HEADER = "Cotal-Delivery-Reason";

/** Trusted delivery reason carried on a Plane-3 DLV copy. */
export type DeliveryReason = "mention" | "durable-channel";

/** Refusal raised when principal mention targets are malformed, over the bound, or unsupported by
 *  the space's bound delivery daemon. */
export class MentionTargetError extends Error {
  readonly code: "USAGE_INVALID" | "TARGET_UNAVAILABLE";
  constructor(code: "USAGE_INVALID" | "TARGET_UNAVAILABLE", message: string) {
    super(message);
    this.name = "MentionTargetError";
    this.code = code;
  }
}

/** Validate a writer's `mentionIds` list before publishing: every entry must be a canonical
 *  `<owner>.<actor>` principal, unique, and within {@link MENTION_TARGETS_MAX}. */
export function validateMentionIds(mentionIds: readonly string[]): string[] {
  if (!Array.isArray(mentionIds)) {
    throw new MentionTargetError("USAGE_INVALID", "mentionIds must be an array of <owner>.<actor> principals");
  }
  if (mentionIds.length > MENTION_TARGETS_MAX) {
    throw new MentionTargetError(
      "USAGE_INVALID",
      `mentionIds may name at most ${MENTION_TARGETS_MAX} targets (got ${mentionIds.length})`,
    );
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of mentionIds) {
    if (typeof raw !== "string") {
      throw new MentionTargetError("USAGE_INVALID", "every mentionIds entry must be a string <owner>.<actor> principal");
    }
    const parsed = parsePrincipalKey(raw);
    if (!parsed) {
      throw new MentionTargetError("USAGE_INVALID", `invalid mention principal "${raw}": expected <owner>.<actor>`);
    }
    if (seen.has(raw)) {
      throw new MentionTargetError("USAGE_INVALID", `duplicate mention principal "${raw}"`);
    }
    seen.add(raw);
    out.push(raw);
  }
  return out;
}

/** Separate wake decision for directed mention routing. A refused wake never alters ambient channel
 *  visibility; future forbid rules plug into this single seam. */
export function mentionWakeAllowed(sender: string, target: string, count: number): boolean {
  return target !== sender && count <= MENTION_TARGETS_MAX;
}

/** Deduplicate resolved mention targets by principal, preserving first-seen order. */
export function dedupeByPrincipal<T extends { principal: string }>(targets: readonly T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const entry of targets) {
    if (seen.has(entry.principal)) continue;
    seen.add(entry.principal);
    out.push(entry);
  }
  return out;
}

/** Resolve the candidate mention targets for a channel post. When `msg.mentionIds` is present
 *  (including when empty), it replaces legacy `msg.mentions` name matching. An over-bound list
 *  emits a warning and routes no mentions (fail closed). */
export function resolveMentionTargets(
  msg: CotalMessage,
  resolveOwnerByName: (name: string) => string | undefined,
  onOverflow: (count: number) => void,
): Array<{ name: string; principal: string }> {
  if (Array.isArray(msg.mentionIds)) {
    if (msg.mentionIds.length > MENTION_TARGETS_MAX) {
      onOverflow(msg.mentionIds.length);
      return [];
    }
    const targets: Array<{ name: string; principal: string }> = [];
    for (const raw of msg.mentionIds) {
      if (typeof raw !== "string") continue;
      const parsed = parsePrincipalKey(raw);
      if (!parsed) continue;
      targets.push({ name: raw, principal: raw });
    }
    return dedupeByPrincipal(targets);
  }
  const targets: Array<{ name: string; principal: string }> = [];
  for (const name of msg.mentions ?? []) {
    const principal = resolveOwnerByName(name);
    if (principal) targets.push({ name, principal });
  }
  return dedupeByPrincipal(targets);
}

/** Decide whether a catch-up copy for `owner` carries the `mentioned` stamp. Only explicit
 *  principal-targeted posts (`msg.mentionIds`) are deterministic on the catch-up path. */
export function catchupMentioned(msg: CotalMessage, owner: string): boolean {
  if (!Array.isArray(msg.mentionIds)) return false;
  if (msg.mentionIds.length > MENTION_TARGETS_MAX) return false;
  if (!msg.mentionIds.includes(owner)) return false;
  return mentionWakeAllowed(msg.from.id, owner, msg.mentionIds.length);
}
