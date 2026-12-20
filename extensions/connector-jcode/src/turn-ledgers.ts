/**
 * The two ledgers of deliveries a Jcode session accepted. What a host run carries, and what a soft
 * interrupt hands the session while that run is dispatched, are the host run's (`surfacedIds`), and
 * only that run's end settles them. What the session accepts while no host run is dispatched is the
 * native turn's (`nativeIds`), and only that turn's own end settles it: acked when it ends cleanly,
 * released when it fails, whether or not a host prompt waits at the dispatch gate meanwhile.
 */
import type { MeshAgent } from "@cotal-ai/connector-core";
import type { HostTurnState } from "./host-turns.js";

type Ledgers = Pick<HostTurnState, "surfacedIds" | "nativeIds" | "hostRun">;

/** Record accepted keys in the ledger of the turn that took them. A key is never recorded twice:
 *  each recorded key is one ack at a boundary. */
export function promoteAccepted(host: Ledgers, keys: readonly string[]): void {
  const known = new Set([...host.surfacedIds, ...host.nativeIds]);
  const ledger = host.hostRun ? host.surfacedIds : host.nativeIds;
  for (const key of keys) {
    if (known.has(key)) continue;
    known.add(key);
    ledger.push(key);
  }
}

/** Whether either ledger holds `key`. */
export const acceptedKey = (host: Ledgers, key: string): boolean => host.surfacedIds.includes(key) || host.nativeIds.includes(key);

/** The native turn ended, or the seat lets its deliveries go: acked when `clean`, released either
 *  way. Says whether there were any. */
export function settleNative(host: Ledgers, agent: Pick<MeshAgent, "drainInboxDeliveries" | "releaseInFlight">, clean: boolean): boolean {
  if (!host.nativeIds.length) return false;
  const keys = host.nativeIds;
  host.nativeIds = [];
  if (clean) agent.drainInboxDeliveries(keys);
  agent.releaseInFlight(keys);
  return true;
}
