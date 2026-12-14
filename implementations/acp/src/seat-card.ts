import type { PresenceAgentEndpoint } from "@cotal-ai/core";
import type { Mesh, SeatRef } from "@cotal-ai/workspace/owner-session";

/** How long a seat may take to show its `agent` endpoint, or the part of it a caller needs, after it
 *  started. A seat can serve its endpoint a moment after it joined, as a Claude Code seat does until its
 *  command mod connects. */
export const SERVE_MS = 20_000;
const POLL_MS = 250;

/**
 * The seat's `agent` endpoint card once `ready` accepts it, or what it shows when `ms` have passed:
 * undefined for a seat that shows none. `ready` defaults to any card, so a caller that reads one flag of
 * it gets the seat's own answer to that flag, and a seat that shows no card at all is the only one waited
 * for.
 */
export async function awaitServed(
  m: Pick<Mesh, "served">,
  seat: SeatRef,
  ready: (card: PresenceAgentEndpoint | undefined) => boolean = (card) => card !== undefined,
  ms: number = SERVE_MS,
): Promise<PresenceAgentEndpoint | undefined> {
  for (const end = Date.now() + ms; !ready(m.served(seat)) && Date.now() < end; ) await new Promise((r) => setTimeout(r, POLL_MS));
  return m.served(seat);
}
