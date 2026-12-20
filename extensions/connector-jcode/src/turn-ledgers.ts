/**
 * The two ledgers of deliveries a Jcode session accepted. What a host run carries, and what a soft
 * interrupt hands the session while that run is dispatched, are the host run's (`surfacedIds`), and
 * only that run's end settles them. What the session accepts while no host run is dispatched is the
 * native turn's (`native`), and only that turn's own end settles it, whatever a later turn does. A
 * steer accepted after the turn it was written into has ended follows that turn's outcome.
 */
import type { MeshAgent } from "@cotal-ai/connector-core";
import type { HostTurnState } from "./host-turns.js";

/** One native turn's deliveries. `outcome` is set once, when the turn's end settled them: acked,
 *  released, or carried to the next native turn because Jcode still held soft interrupts queued. */
export interface NativeLedger {
  ids: string[];
  outcome?: "ack" | "release" | "carry";
}

type Ledgers = Pick<HostTurnState, "surfacedIds" | "native" | "hostRun">;
type Settler = Pick<MeshAgent, "drainInboxDeliveries" | "releaseInFlight">;

const settleKeys = (agent: Settler, keys: string[], ack: boolean): void => {
  if (!keys.length) return;
  if (ack) agent.drainInboxDeliveries(keys);
  agent.releaseInFlight(keys);
};

/** Record accepted keys with the turn that took them: `into` is the native turn the steer was
 *  written into. One already settled settles them its way now; an open one, or a dispatched host
 *  run, records them. A key is never recorded twice: each recorded key is one ack at a boundary. */
export function promoteAccepted(host: Ledgers, agent: Settler, keys: readonly string[], into: NativeLedger = host.native): void {
  if (into.outcome === "carry") return promoteAccepted(host, agent, keys, host.native);
  const known = new Set([...host.surfacedIds, ...host.native.ids]);
  const fresh = [...new Set(keys)].filter((key) => !known.has(key));
  if (into.outcome) return settleKeys(agent, fresh, into.outcome === "ack");
  (host.hostRun ? host.surfacedIds : into.ids).push(...fresh);
}

/** Whether either ledger holds `key`. */
export const acceptedKey = (host: Ledgers, key: string): boolean => host.surfacedIds.includes(key) || host.native.ids.includes(key);

/** The native turn ended, or the seat lets its deliveries go: acked, released, or carried to the
 *  next native turn, which then holds them. Later turns start a ledger of their own. Says whether
 *  the turn held any. */
export function settleNative(host: Ledgers, agent: Settler, outcome: NonNullable<NativeLedger["outcome"]>): boolean {
  const ended = host.native;
  const keys = ended.ids;
  ended.ids = [];
  ended.outcome = outcome;
  host.native = { ids: outcome === "carry" ? keys : [] };
  if (outcome !== "carry") settleKeys(agent, keys, outcome === "ack");
  return keys.length > 0;
}
