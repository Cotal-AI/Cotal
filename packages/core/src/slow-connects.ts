import net from "node:net";

const NODE_DEFAULT_MS = 250;

/** Node tries the addresses of a host one after the other and cancels each attempt but the last after 250 ms. Where
 *  connecting takes longer, or the process is held up that long, and the last address has no route, as an IPv6 address
 *  on an IPv4 line, every attempt is lost and the host cannot be reached at all. This gives each address one second.
 *  That is enough for a satellite line, and a first address that never answers does not hold up the next one for longer.
 *  A limit other than 250 ms, set with `--network-family-autoselection-attempt-timeout`, stays. A runtime without this
 *  limit has none to raise. */
export function allowSlowConnects(): void {
  if (net.getDefaultAutoSelectFamilyAttemptTimeout?.() === NODE_DEFAULT_MS) net.setDefaultAutoSelectFamilyAttemptTimeout(1_000);
}

/** The same for one socket whose question has `budgetMs` in all. An address gets no more than a quarter of that, or
 *  250 ms where that is longer, so that one that never answers leaves time for the next one and for the dial that may
 *  follow. A WebSocket and a `fetch` take no such option and use the limit of the process. */
export function slowConnectWithin(budgetMs: number): { autoSelectFamilyAttemptTimeout?: number } {
  allowSlowConnects();
  const limit = net.getDefaultAutoSelectFamilyAttemptTimeout?.();
  return limit === undefined ? {} : { autoSelectFamilyAttemptTimeout: Math.min(limit, Math.max(NODE_DEFAULT_MS, Math.floor(budgetMs / 4))) };
}
