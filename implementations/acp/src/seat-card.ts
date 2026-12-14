import type { PresenceAgentEndpoint } from "@cotal-ai/core";
import type { Mesh, SeatRef } from "@cotal-ai/workspace/owner-session";

/** How long a seat may take to show its `agent` endpoint, or the part of it a caller needs, after it
 *  started. A seat can serve its endpoint a moment after it joined, as a Claude Code seat does until its
 *  command mod connects. */
const SERVE_MS = 20_000;
const POLL_MS = 250;

type Seen = Pick<Mesh, "served" | "presence">;

const pause = (): Promise<void> => new Promise((r) => setTimeout(r, POLL_MS));

/**
 * The seat's `agent` endpoint card once `ready` accepts it, or what it shows when {@link SERVE_MS} have
 * passed: undefined for a seat that shows none. `ready` defaults to any card, so a caller that reads one
 * flag of it gets the seat's own answer to that flag, and a seat that shows no card at all is the only one
 * waited for.
 *
 * Only a seat that is in the roster and not asleep can still be starting. One that is offline, asleep or
 * stopped has no card to wait for, so the wait ends at once when the roster no longer shows the seat or
 * shows it asleep. A seat that is live and never shows a card waits the whole bound at each read.
 */
export async function awaitServed(
  m: Seen,
  seat: SeatRef,
  ready: (card: PresenceAgentEndpoint | undefined) => boolean = (card) => card !== undefined,
): Promise<PresenceAgentEndpoint | undefined> {
  const mayStart = (): boolean => {
    const row = m.presence(seat);
    return row !== undefined && row.status !== "asleep";
  };
  for (const end = Date.now() + SERVE_MS; !ready(m.served(seat)) && mayStart() && Date.now() < end; ) await pause();
  return m.served(seat);
}

/**
 * The seat's card for a read that must not make a command wait where it completed at once before: it waits
 * only on evidence that a card is coming, that is a seat in the roster and not asleep whose process started
 * less than {@link SERVE_MS} ago by the start time its presence carries. A start time in the future, missing
 * or not a number is no evidence, so a wrong clock cannot make a seat that never shows a card wait at every
 * read. The wait ends when the card shows, the seat leaves the roster or sleeps, or the seat is no longer young.
 */
export async function awaitYoungServed(m: Seen, seat: SeatRef): Promise<PresenceAgentEndpoint | undefined> {
  const young = (): boolean => {
    const row = m.presence(seat);
    if (row === undefined || row.status === "asleep") return false;
    const age = Date.now() - (row.runtime?.startedAt ?? Number.NaN);
    return age >= 0 && age < SERVE_MS;
  };
  while (m.served(seat) === undefined && young()) await pause();
  return m.served(seat);
}
