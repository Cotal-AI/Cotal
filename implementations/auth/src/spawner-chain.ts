import { parseAgentStartChain, parsePrincipalKey, type AgentChainEntry } from "@cotal-ai/core";
import type { ActorKind, ActorRow } from "./ledger.js";

/** One starter of a managed agent: a person by person key, or an agent by permanent agent ID. */
export type StartEntry = AgentChainEntry;

type Reader = (owner: string, actor: string) => (ActorRow & { kind: ActorKind }) | undefined;

/**
 * The chain a managed row records at admission (SPEC 15.3), nearest starter first and root last. A
 * launch by a person's interactive row records that person. A launch by an agent records the agent
 * followed by its own recorded chain. A launch with no parent records the empty chain. A spawner that
 * is a managed row with no permanent agent ID or no recorded chain yields undefined, never a partial
 * chain: dropping an ancestor would drop its forbids.
 */
export function recordedStartChain(parent: string | undefined, read: Reader): StartEntry[] | undefined {
  if (parent === undefined) return [];
  const key = parsePrincipalKey(parent);
  const starter = key === null ? undefined : read(key.owner, key.actor);
  if (starter === undefined) return undefined;
  if (starter.kind === "interactive") return [{ kind: "person", id: starter.owner }];
  if (starter.agentUid === undefined || starter.startChain === undefined) return undefined;
  return [{ kind: "agent", id: starter.agentUid }, ...starter.startChain];
}

function sameEntry(entry: unknown, expected: StartEntry): boolean {
  return typeof entry === "object" && entry !== null && Reflect.get(entry, "kind") === expected.kind && Reflect.get(entry, "id") === expected.id;
}

export function sameStartChain(a: readonly unknown[] | undefined, b: readonly StartEntry[] | undefined): boolean {
  return a === b || (a !== undefined && b !== undefined && a.length === b.length && a.every((entry, i) => sameEntry(entry, b[i])));
}

/**
 * Checks a recorded chain as read: on a managed row only, and by the one parser of a start chain. A row
 * that records no permanent agent ID has no agent of its own that its chain could name.
 */
export function assertRecordedStartChain(row: { startChain?: unknown; agentUid?: string }, kind: ActorKind): void {
  if (kind !== "managed-agent") throw new Error("an interactive grant must not carry a start chain");
  parseAgentStartChain(row.startChain, row.agentUid);
}
