import { parsePrincipalKey } from "@cotal-ai/core";
import { isAgentUid } from "./agent-uid-check.js";
import type { ActorKind, ActorRow } from "./ledger.js";

type Reader = (owner: string, actor: string) => (ActorRow & { kind: ActorKind }) | undefined;

/**
 * The chain a managed row records at admission (SPEC 15.3): the spawning agent's permanent agent ID
 * followed by the spawner's own recorded chain, nearest spawner first. A launch with no parent or by
 * a person's interactive row records the empty chain. A spawner that is a managed row with no
 * permanent agent ID or no recorded chain yields undefined, never a partial chain: dropping an
 * ancestor would drop its forbids.
 */
export function recordedSpawnerChain(parent: string | undefined, read: Reader): string[] | undefined {
  if (parent === undefined) return [];
  const key = parsePrincipalKey(parent);
  const spawner = key === null ? undefined : read(key.owner, key.actor);
  if (spawner === undefined) return undefined;
  if (spawner.kind === "interactive") return [];
  if (spawner.agentUid === undefined || spawner.spawnerChain === undefined) return undefined;
  return [spawner.agentUid, ...spawner.spawnerChain];
}

export function sameSpawnerChain(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  return a === b || (a !== undefined && b !== undefined && a.length === b.length && a.every((uid, i) => uid === b[i]));
}

/** Checks a recorded chain as read: a managed row only, a list of permanent agent IDs, none twice, never the row's own. */
export function assertRecordedSpawnerChain(row: { spawnerChain?: unknown; agentUid?: unknown }, kind: ActorKind): void {
  const chain = row.spawnerChain;
  if (kind !== "managed-agent") throw new Error("an interactive grant must not carry a spawner chain");
  if (!Array.isArray(chain) || !chain.every(isAgentUid)) throw new Error("spawnerChain must be a list of permanent agent IDs");
  if (new Set<unknown>(chain).size !== chain.length) throw new Error("spawnerChain repeats an agent");
  if (row.agentUid !== undefined && chain.includes(row.agentUid)) throw new Error("spawnerChain names the agent itself");
}
