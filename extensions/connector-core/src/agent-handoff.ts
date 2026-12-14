import type { AttentionMode, ChannelMode } from "@cotal-ai/core";
import type { RecallMark } from "./agent-inbox-model.js";
import type { ActiveTurn, SettledTurn } from "./agent-turns.js";

/** Private serializable inbox bookkeeping handed across an in-process worker swap. */
export interface AgentInboxHandoffState {
  handledIds: string[];
  handledIdsPrev: string[];
  attention: AttentionMode;
  channelModes: Array<[string, ChannelMode]>;
  focusSince?: number;
  recallCursor: RecallMark;
  aheadDelivered: string[];
  surfacedIds: string[];
}

/** Private serializable per-seat MeshAgent bookkeeping handed across an in-process worker swap. */
export interface AgentHandoffState {
  readonly v: 1;
  inbox: AgentInboxHandoffState;
  unanswered: Array<[string, { fromId: string; contextId?: string; text?: string; pending?: boolean }]>;
  activeTurns: ActiveTurn[];
  settledTurns: Array<[string, SettledTurn]>;
  contextId?: string;
  switchedModel?: { model: string; variant?: string };
}

/** Validate an opaque handoff payload returned by {@link MeshAgent.suspendForHandoff}. */
export function parseAgentHandoff(raw: unknown): AgentHandoffState | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Partial<AgentHandoffState>;
  if (r.v !== 1 || !r.inbox || typeof r.inbox !== "object") return undefined;
  if (!Array.isArray(r.inbox.handledIds) || !Array.isArray(r.inbox.handledIdsPrev) || !Array.isArray(r.inbox.channelModes)) return undefined;
  if (!Array.isArray(r.unanswered) || !Array.isArray(r.activeTurns) || !Array.isArray(r.settledTurns)) return undefined;
  return r as AgentHandoffState;
}

export function restoreMap<K, V>(target: Map<K, V>, entries: ReadonlyArray<readonly [K, V]>): void {
  target.clear();
  for (const [key, value] of entries) target.set(key, value);
}

export function restoreActiveTurns(target: Map<string, ActiveTurn>, turns: readonly ActiveTurn[]): void {
  target.clear();
  for (const turn of turns) target.set(turn.goalId, { ...turn });
}
