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
  focusRoute?: "legacy" | "isolated";
  pluginFocusSince?: Array<[string, number]>;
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
  const { focusRoute, pluginFocusSince } = r.inbox;
  if (focusRoute !== undefined && focusRoute !== "legacy" && focusRoute !== "isolated") return undefined;
  if (pluginFocusSince !== undefined && (focusRoute !== "isolated" || !Array.isArray(pluginFocusSince) ||
    !pluginFocusSince.every((row) => Array.isArray(row) && row.length === 2 && typeof row[0] === "string" &&
      Number.isSafeInteger(row[1]) && row[1] >= 0))) return undefined;
  if (!Array.isArray(r.unanswered) || !Array.isArray(r.activeTurns) || !Array.isArray(r.settledTurns)) return undefined;
  return r as AgentHandoffState;
}

/** The parts of a MeshAgent that a handoff reads. Each is the live object, read at the moment of the call. */
export interface AgentHandoffParts {
  readonly inbox: { exportHandoffState(surfacedIds: readonly string[]): AgentInboxHandoffState };
  readonly unanswered: ReadonlyMap<string, AgentHandoffState["unanswered"][number][1]>;
  readonly activeTurns: ReadonlyMap<string, ActiveTurn>;
  readonly settledTurns: ReadonlyMap<string, SettledTurn>;
  readonly messaging: { readonly contextId: string | undefined };
  readonly presence: { exportSwitchedModel(): AgentHandoffState["switchedModel"] };
}

/** Build the state {@link MeshAgent.suspendForHandoff} returns: copies, so the old agent's maps stay its own. */
export function exportAgentHandoff(parts: AgentHandoffParts, surfacedIds: readonly string[]): AgentHandoffState {
  return {
    v: 1,
    inbox: parts.inbox.exportHandoffState(surfacedIds),
    unanswered: [...parts.unanswered.entries()].map(([k, v]) => [k, { ...v }]),
    activeTurns: [...parts.activeTurns.values()].map((t) => ({ ...t })),
    settledTurns: [...parts.settledTurns.entries()].map(([k, v]) => [k, { ...v }]),
    contextId: parts.messaging.contextId,
    switchedModel: parts.presence.exportSwitchedModel(),
  };
}

/** The parts of a MeshAgent that a restored handoff is written into. */
export interface AgentRestoreTargets {
  readonly inbox: { importHandoffState(state: AgentInboxHandoffState): void };
  readonly unanswered: Map<string, AgentHandoffState["unanswered"][number][1]>;
  readonly activeTurns: Map<string, ActiveTurn>;
  readonly settledTurns: Map<string, SettledTurn>;
  readonly messaging: { setContextId(contextId: string | undefined): void };
  readonly presence: { restoreSwitchedModel(switched: AgentHandoffState["switchedModel"]): void };
}

/** Apply an opaque handoff payload to a new agent. A payload that does not validate changes nothing. */
export function applyAgentHandoff(raw: unknown, targets: AgentRestoreTargets): void {
  const restored = parseAgentHandoff(raw);
  if (!restored) return;
  targets.inbox.importHandoffState(restored.inbox);
  restoreMap(targets.unanswered, restored.unanswered);
  restoreActiveTurns(targets.activeTurns, restored.activeTurns);
  restoreMap(targets.settledTurns, restored.settledTurns);
  if (restored.contextId) targets.messaging.setContextId(restored.contextId);
  targets.presence.restoreSwitchedModel(restored.switchedModel);
}

export function restoreMap<K, V>(target: Map<K, V>, entries: ReadonlyArray<readonly [K, V]>): void {
  target.clear();
  for (const [key, value] of entries) target.set(key, value);
}

export function restoreActiveTurns(target: Map<string, ActiveTurn>, turns: readonly ActiveTurn[]): void {
  target.clear();
  for (const turn of turns) target.set(turn.goalId, { ...turn });
}
