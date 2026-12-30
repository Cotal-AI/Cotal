import { setTimeout as wait } from "node:timers/promises";
import { setMaxListeners } from "node:events";
import { type CredentialLedgerRow, type KickTarget } from "@cotal-ai/core";
import { checkedEviction, type makeDeliveryAdminEvictor } from "./barrier-evict.js";
import { listConnectionRecords } from "./connection-records.js";
import { credRowKey, markLedgerRowRevoked, parseLedgerRow } from "./credential-ledger.js";
import { DELIVERY_ADMIN_REQUEST_TIMEOUT_MS } from "./delivery-admin.js";
import { readUidReservation, registryScanner, registryStores, type LifecycleRegistry } from "./lifecycle-registry.js";

const STORE_MS = 5_000;
const DAEMON_MS = DELIVERY_ADMIN_REQUEST_TIMEOUT_MS + 5_000;
const EVICT_GROUP = 256;
const PLACES = 8;

export const enforcementSleep = (ms: number, signal: AbortSignal) => wait(ms, undefined, { signal });

export async function boundedEnforcement<T>(signal: AbortSignal, label: string, operation: (admitted: () => boolean) => Promise<T>, ms = STORE_MS): Promise<T> {
  signal.throwIfAborted();
  const timer = new AbortController(), deadline = performance.now() + ms;
  const admitted = () => !signal.aborted && performance.now() < deadline;
  const expired = () => new Error(`${label} timed out`);
  let stop!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    stop = () => reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
  });
  try {
    const result = await Promise.race([operation(admitted), aborted, wait(ms, undefined, { signal: timer.signal }).then(() => { throw expired(); })]);
    if (!admitted()) { signal.throwIfAborted(); throw expired(); }
    return result;
  } finally {
    timer.abort();
    signal.removeEventListener("abort", stop);
  }
}

/** Timeouts release the slot even when the underlying connection has not answered. */
function places(signal: AbortSignal) {
  let running = 0;
  const queue: (() => void)[] = [];
  return async <T>(run: () => Promise<T>): Promise<T> => {
    if (running < PLACES) running++;
    else await new Promise<void>(resolve => queue.push(resolve));
    try { signal.throwIfAborted(); return await run(); }
    finally {
      const next = queue.shift();
      if (next) next(); else running--;
    }
  };
}

function credential(entry: { operation: string; value: Uint8Array } | null, key: string): CredentialLedgerRow {
  if (!entry || entry.operation !== "PUT") throw new Error(`missing credential row ${key}`);
  return parseLedgerRow(entry.value, key);
}

export function enforcementIO(deps: { registry: LifecycleRegistry; evict: ReturnType<typeof makeDeliveryAdminEvictor> }, signal: AbortSignal) {
  setMaxListeners(0, signal);
  const { authKv } = registryStores(deps.registry), scanner = registryScanner(deps.registry);
  const revokePlace = places(signal), daemonPlace = places(signal);
  const store = <T>(label: string, run: (admitted: () => boolean) => Promise<T>) => boundedEnforcement(signal, label, run);
  const daemon = <T>(label: string, run: () => Promise<T>) => daemonPlace(() => boundedEnforcement(signal, label, run, DAEMON_MS));
  return {
    store, daemon,
    async target(lifecycleUid: string) {
      const reservation = await store("read UID reservation", () => readUidReservation(deps.registry, lifecycleUid));
      if (!reservation) throw new Error("UID reservation missing");
      return { ...reservation, lifecycleUid };
    },
    async rows(target: { owner: string; actor: string; lifecycleUid: string }, ids: readonly string[], revoke: boolean) {
      const holder = `${target.owner}.${target.actor}`;
      const results = await Promise.allSettled(ids.map(id => revokePlace(async () => {
        const key = credRowKey(target.lifecycleUid, id);
        const entry = await store(`read ${key}`, () => authKv.get(key));
        const prior = credential(entry, key);
        if (prior.holderPrincipal !== holder) throw new Error("credential holder differs from UID reservation");
        if (revoke && prior.state === "active") await store(`revoke ${key}`, () => markLedgerRowRevoked(authKv, key, entry ?? undefined));
        const row = revoke ? credential(await store(`read back ${key}`, () => authKv.get(key)), key) : prior;
        if (row.state !== "revoked" || row.holderPrincipal !== prior.holderPrincipal) throw new Error(`revocation of ${key} did not read back`);
        return row;
      })));
      return results.map(result => {
        if (result.status === "rejected") throw result.reason;
        return result.value;
      });
    },
    async kick(rows: readonly CredentialLedgerRow[]): Promise<number> {
      const targets = new Map<string, Map<string, KickTarget>>();
      for (const row of rows) {
        const pairs = await store("read connection records", () => listConnectionRecords(scanner, row.lifecycleUid, row.credentialId, deps.registry.space));
        const held = targets.get(row.holderPrincipal) ?? new Map<string, KickTarget>();
        for (const pair of pairs) held.set(`${pair.serverId}.${pair.cid}`, pair);
        targets.set(row.holderPrincipal, held);
      }
      let kicked = 0;
      for (const [principal, byPair] of targets) {
        const pairs = [...byPair.values()];
        for (let i = 0; i < pairs.length; i += EVICT_GROUP) {
          const group = pairs.slice(i, i + EVICT_GROUP);
          const answer = await daemon("eviction request", () => deps.evict(principal, group));
          const checked = checkedEviction(principal, answer, () => undefined);
          if (!checked?.verifiedGone || checked.kicked > group.length) throw new Error("delivery did not verify the connection group gone");
          kicked += checked.kicked;
        }
      }
      return kicked;
    },
  };
}
