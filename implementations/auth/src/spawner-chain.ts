import { isDerivedOwner, parsePrincipalKey } from "@cotal-ai/core";
import { isAgentUid } from "./agent-uid-check.js";
import type { ActorKind, ActorRow } from "./ledger.js";

/** One starter of a managed agent: a person by person key, or an agent by permanent agent ID. */
export type StartEntry = { kind: "agent"; id: string } | { kind: "person"; id: string };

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

function assertStartEntry(entry: unknown): StartEntry {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) throw new Error("startChain entries must be { kind, id }");
  const keys = Object.keys(entry).sort().join(",");
  const kind: unknown = Reflect.get(entry, "kind");
  const id: unknown = Reflect.get(entry, "id");
  if (keys !== "id,kind") throw new Error("startChain entries hold kind and id and nothing else");
  if (kind === "agent" && typeof id === "string" && isAgentUid(id)) return { kind, id };
  if (kind === "person" && typeof id === "string" && isDerivedOwner(id)) return { kind, id };
  throw new Error("startChain entries are an agent with a permanent agent ID or a person with a person key");
}

/** Checks a recorded chain as read: a managed row only, closed entries, a person only last, none twice, never the row's own agent. */
export function assertRecordedStartChain(row: { startChain?: unknown; agentUid?: unknown }, kind: ActorKind): void {
  const chain = row.startChain;
  if (kind !== "managed-agent") throw new Error("an interactive grant must not carry a start chain");
  if (!Array.isArray(chain)) throw new Error("startChain must be a list of entities");
  const entries = chain.map(assertStartEntry);
  if (entries.some((entry, i) => entry.kind === "person" && i !== entries.length - 1)) throw new Error("startChain has a person before its last entry");
  if (new Set(entries.map((entry) => `${entry.kind}:${entry.id}`)).size !== entries.length) throw new Error("startChain repeats an entity");
  if (row.agentUid !== undefined && entries.some((entry) => entry.kind === "agent" && entry.id === row.agentUid)) throw new Error("startChain names the agent itself");
}
