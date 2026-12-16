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
 * stopped has no card to wait for, so the wait ends at once when the seat is absent from the roster or
 * shown asleep. A seat that is live and never shows a card waits the whole bound at each read.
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

/** The start time of the seat's process when the seat is in the roster, awake, and its presence dates that
 *  start less than {@link SERVE_MS} ago. A start time in the future, missing or not a number gives none, so a
 *  wrong clock proves nothing. */
function recentStart(m: Seen, seat: SeatRef): number | undefined {
  const row = m.presence(seat);
  if (row === undefined || row.status === "asleep") return undefined;
  const start = row.runtime?.startedAt;
  const age = Date.now() - (start ?? Number.NaN);
  return age >= 0 && age < SERVE_MS ? start : undefined;
}

/**
 * The seat's card for a read that must not make a command wait where it completed at once before: it waits
 * only on evidence that a card is coming, that is a seat whose process {@link recentStart} dates. The wait
 * ends when the card shows, the seat leaves the roster or sleeps, or the seat's age reaches {@link SERVE_MS}.
 */
export async function awaitYoungServed(m: Seen, seat: SeatRef): Promise<PresenceAgentEndpoint | undefined> {
  while (m.served(seat) === undefined && recentStart(m, seat) !== undefined) await pause();
  return m.served(seat);
}

/** What is known of a seat that shows no card: it is asleep, Cotal cannot see it in the roster, or it is live
 *  and its process started recently. */
export type Unserved = "asleep" | "unreachable" | "recent";

/**
 * The seat's card as {@link awaitServed} waits for it, or why there is none, read from the seat's presence
 * when the wait ends. Asleep comes first, then a seat the roster does not show. A seat is recent only when
 * its start was recent at the call's entry and its presence still dates the same process, so a different
 * process never inherits the old start. Anything else is unreachable.
 */
export async function awaitServedOrWhy(m: Seen, seat: SeatRef): Promise<PresenceAgentEndpoint | Unserved> {
  const entry = recentStart(m, seat);
  const card = await awaitServed(m, seat);
  if (card !== undefined) return card;
  const row = m.presence(seat);
  if (row?.status === "asleep") return "asleep";
  if (row === undefined) return "unreachable";
  return entry !== undefined && row.runtime?.startedAt === entry ? "recent" : "unreachable";
}

/** The refusal a person reads for a model switch or a setting change on a seat that shows no card. */
export function unservedRefusal(seat: SeatRef, why: Unserved, what: "model" | "setting"): string {
  const model = what === "model";
  if (why === "asleep") return `${seat.name} is asleep. You can change ${model ? "the model" : "this setting"} when it is awake.`;
  if (why === "recent") return `${seat.name} started recently. Try changing ${model ? "the model" : "this setting"} again in a moment.`;
  return `Cotal couldn't reach ${seat.name} to change ${model ? "the model" : "this setting"}. Try again in a moment.`;
}
