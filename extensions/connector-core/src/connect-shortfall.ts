import { checkConversationApprovedSelection, type ConversationSelection } from "@cotal-ai/core";
import type { AgentConfig } from "./config.js";

/** One thing a `cotal_connect` asked for that the opened connection does not hold. `asked` is the
 *  access a channel was asked with. `granted` is the access it holds, set only for kind `access`. */
export interface LeftOut {
  kind: "channel" | "access" | "capability" | "role";
  name: string;
  asked?: string;
  granted?: string;
}

/** What `asked` names that `config` does not hold. A channel is compared as the host returned it:
 *  a pattern is held only when the configuration lists that same pattern. The connect-time read set is
 *  empty for a conversation, so reading is judged by the read ACL. */
export function leftOut(asked: ConversationSelection | undefined, config: AgentConfig): LeftOut[] {
  if (!asked) return [];
  const items: LeftOut[] = [];
  for (const { channel, access } of asked.channels) {
    if (!config.allowSubscribe.includes(channel)) items.push({ kind: "channel", name: channel, asked: access });
    else if (access === "read-post" && !config.allowPublish.includes(channel)) items.push({ kind: "access", name: channel, asked: access, granted: "read" });
  }
  const held = config.capabilities ?? [];
  for (const capability of asked.capabilities)
    if (!capability.startsWith("role:") && !held.includes(capability)) items.push({ kind: "capability", name: capability });
  if (asked.role !== null && config.role !== asked.role) items.push({ kind: "role", name: asked.role });
  return items;
}

/** The only reasons stock words itself. Any other code, and any code that conflicts, prints the neutral sentence. */
const REASONS: ReadonlyMap<string, string> = new Map([
  ["outside-access", "outside the approver's access; the host does not say when it checked"],
  ["not-approved", "not approved"],
]);
const NEUTRAL = "The host gave no reason that can be shown.";
const APPROVED_NOT_ISSUED = "The host reports it approved; not issued.";
/** Most reasons, and most capabilities in an approved selection, one outcome may carry. */
const MAX_OUTCOME_ITEMS = 64;

/** What a host's report adds to the left-out lines: a clause per item and one summary line. It is
 *  display only. It never adds, removes or changes an item, and holds no text a host wrote. */
export interface Annotation {
  clauses: ReadonlyMap<LeftOut, string>;
  summary: string;
}

const NONE: Annotation = { clauses: new Map(), summary: "" };
const keyOf = (kind: string, name: string) => `${kind}\0${name}`;

function reportedApproved(approved: ConversationSelection | undefined): ConversationSelection | undefined {
  if (approved === undefined) return undefined;
  try {
    if (Array.isArray((approved as { capabilities?: unknown }).capabilities) && approved.capabilities.length > MAX_OUTCOME_ITEMS) return undefined;
    return checkConversationApprovedSelection(approved);
  } catch {
    return undefined;
  }
}

function holdsApproved(item: LeftOut, approved: ConversationSelection): boolean {
  switch (item.kind) {
    case "channel": return approved.channels.some((c) => c.channel === item.name);
    case "access": return approved.channels.some((c) => c.channel === item.name && c.access === "read-post");
    case "capability": return approved.capabilities.includes(item.name);
    case "role": return approved.role === item.name;
  }
}

/** The host's approved list, cut to what the call asked for so no name from another approval shows. */
function approvedLine(asked: ConversationSelection, approved: ConversationSelection): string {
  const listed = [
    ...approved.channels.filter((c) => asked.channels.some((a) => a.channel === c.channel)).map((c) => `#${c.channel} (${c.access})`),
    ...approved.capabilities.filter((c) => !c.startsWith("role:") && asked.capabilities.includes(c)),
    ...(approved.role !== null && approved.role === asked.role ? [`role ${approved.role}`] : []),
  ];
  if (listed.length) return `The host reports approved: ${listed.join(", ")}.`;
  const anything = approved.channels.length > 0 || approved.capabilities.length > 0 || approved.role !== null;
  return anything ? "The host reports none of the requested items approved." : "The host reports nothing approved.";
}

/** What a host's `outcome` says about `items`, as display text. `items` come from {@link leftOut} and
 *  are never changed: a report cannot hide one. Nothing is said when nothing was asked or left out,
 *  when the outcome is not an object, when it carries more than {@link MAX_OUTCOME_ITEMS} reasons, or
 *  when its approved selection is present and malformed or oversized.
 *  A reason matches an item by kind and name, and one for anything else is dropped. A recognized code
 *  prints stock wording only when it stands alone and the host does not also report the item approved. */
export function annotate(items: readonly LeftOut[], asked: ConversationSelection | undefined, outcome: unknown): Annotation {
  if (!asked || items.length === 0 || typeof outcome !== "object" || outcome === null) return NONE;
  const { approved: reportedBy, reasons } = outcome as { approved?: ConversationSelection; reasons?: unknown };
  if (reasons !== undefined && (!Array.isArray(reasons) || reasons.length > MAX_OUTCOME_ITEMS)) return NONE;
  const approved = reportedApproved(reportedBy);
  if (reportedBy !== undefined && approved === undefined) return NONE;
  const codes = new Map<string, Set<string>>();
  for (const reason of (reasons ?? []) as unknown[]) {
    if (typeof reason !== "object" || reason === null) continue;
    const { kind, name, code } = reason as Record<string, unknown>;
    if (typeof kind !== "string" || typeof name !== "string") continue;
    const key = keyOf(kind, name);
    const seen = codes.get(key) ?? new Set<string>();
    seen.add(typeof code === "string" ? code : "");
    codes.set(key, seen);
  }
  const clauses = new Map<LeftOut, string>();
  for (const item of items) {
    const held = approved !== undefined && holdsApproved(item, approved);
    const seen = codes.get(keyOf(item.kind, item.name));
    const stated = seen !== undefined && seen.size === 1 && !held ? REASONS.get([...seen][0]!) : undefined;
    const parts = [...(held ? [APPROVED_NOT_ISSUED] : []), ...(seen ? [stated ? `The host reports: ${stated}.` : NEUTRAL] : [])];
    if (parts.length) clauses.set(item, parts.join(" "));
  }
  return { clauses, summary: approved ? approvedLine(asked, approved) : "" };
}

function sentence(item: LeftOut): string {
  switch (item.kind) {
    case "channel": return `Requested #${item.name} with ${item.asked}. Not granted.`;
    case "access": return `Requested ${item.asked} on #${item.name}. Granted ${item.granted}; posting not granted.`;
    case "capability": return `Requested the ${item.name} capability. Not granted.`;
    case "role": return `Requested the role ${item.name}. Not granted.`;
  }
}

/** One line per item, then the summary line when there is one, each led by a newline so the text
 *  follows the access line directly. Empty when nothing is left out. */
export function renderLeftOut(items: readonly LeftOut[], annotation: Annotation = NONE): string {
  const lines = items.map((item) => [sentence(item), annotation.clauses.get(item)].filter(Boolean).join(" "));
  if (annotation.summary) lines.push(annotation.summary);
  return lines.map((line) => `\n${line}`).join("");
}
