import { setTimeout as delay } from "node:timers/promises";
import { foreignSlotHeldFrom, GovernanceSlotCasLost } from "@cotal-ai/core";

/** How long a start keeps trying while other Managers of its space register. */
export const CONTENTION_MS = 15_000;

/** Managers of one space register one at a time. One that finds another at it waits a random while, longer each time, and
 *  registers again, the last time at `deadline`. Any other refusal ends the start at once. */
export async function registerAfterContention<T>(register: () => Promise<T>, deadline: number): Promise<T> {
  for (let retries = 0; ; retries++) {
    try {
      return await register();
    } catch (error) {
      // A fresh attempt re-reads the governance head and validates the registration under its gate.
      if (!(error instanceof GovernanceSlotCasLost) && foreignSlotHeldFrom(error)?.condition !== "in-flight") throw error;
      const left = deadline - Date.now();
      if (left <= 0) throw error;
      await delay(Math.min(left, Math.random() * Math.min(CONTENTION_MS, 250 * 2 ** retries)));
    }
  }
}
