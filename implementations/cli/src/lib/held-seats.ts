import { homedir } from "node:os";
import { join } from "node:path";
import { drainSeats } from "@cotal-ai/seat";

/** One seat a custodian holds for the next start of the Manager that released it, or one a person
 *  ended whose authority still awaits retirement by that start. */
export interface HeldSeat {
  id: string;
  state: "held" | "ended";
  instanceId: string;
  releasedAt: string;
}

/** The held and ended seats in this user's local custody store (`COTAL_SEAT_ROOT`, else
 *  `~/.cotal/seats`), read without contacting any custodian or Manager. `unreadable` names a store
 *  that could not be read. A host with no custody transport has no store to read and lists none. */
export async function readHeldSeats(): Promise<{ seats: HeldSeat[]; unreadable?: string }> {
  if (process.platform !== "linux") return { seats: [] };
  const root = process.env.COTAL_SEAT_ROOT ?? join(homedir(), ".cotal", "seats");
  try {
    const entries = await drainSeats(root);
    return { seats: entries.flatMap((entry) => (entry.state === "held" || entry.state === "ended") && entry.instanceId && entry.releasedAt
      ? [{ id: entry.id, state: entry.state, instanceId: entry.instanceId, releasedAt: entry.releasedAt }] : []) };
  } catch {
    return { seats: [], unreadable: root };
  }
}

/** The lines doctor prints for the held and ended seats, and for a store it could not read. */
export function heldSeatLines(read: { seats: readonly HeldSeat[]; unreadable?: string }): string[] {
  const lines = read.seats.map((seat) => seat.state === "ended"
    ? `${seat.id}: ended; its authority awaits retirement by the next start of Manager ${seat.instanceId}`
    : `${seat.id}: held for the next start of Manager ${seat.instanceId} since ${seat.releasedAt}`);
  if (read.unreadable !== undefined) lines.push(`Held seats: unknown. The local custody store at ${read.unreadable} could not be read.`);
  return lines;
}
