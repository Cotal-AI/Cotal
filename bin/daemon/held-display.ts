import { homeCotalDir } from "@cotal-ai/workspace";
import { readHeldAgents, type HeldAgents } from "./held-agents.js";

const UNKNOWN: HeldAgents = { state: "unknown" };

/**
 * The held-agents member of a stopped service's portrait. Only this daemon decides unknown: any failure of the read is unknown and never a count.
 */
export async function heldAgentsOfStoppedService(home: string | undefined): Promise<HeldAgents> {
  // `readHeldSeats` throws `unsupportedTransport` off Linux (packages/seat/src/held-seats.ts), so no custodian holds a seat there and no read is made.
  if (process.platform !== "linux") return { state: "known", count: 0 };
  try { return await readHeldAgents(home ?? homeCotalDir()); } catch { return UNKNOWN; }
}

/** A plain Remove asks first beside a held seat or a held state that could not be read. Only known 0 or no member skips the question. */
export const heldNeedsConfirmation = (held: HeldAgents | undefined): boolean => held !== undefined && (held.state === "unknown" || held.count > 0);
