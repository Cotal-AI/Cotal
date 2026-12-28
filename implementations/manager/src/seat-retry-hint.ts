import { controlCall } from "@cotal-ai/core";
import { setTimeout as delay } from "node:timers/promises";
import type { ManagedAgent } from "./seat-types.js";

const HINT_SPACING_MS = 250;
const HINT_WINDOW_MS = 4_000;
const CONTROL_LIMIT = { timeoutMs: 500, maxReplyBytes: 4_096 };

/** A reconnect edge has one bounded batch. Never catch up in a burst or retry an unanswered hint. */
export async function hintLocalSeats(seats: ReadonlyMap<string, ManagedAgent>, connected: () => boolean,
  call: typeof controlCall = controlCall): Promise<void> {
  const start = performance.now();
  const candidates = [...seats].filter(([, seat]) => seat.control && !seat.handedOff && !seat.terminalizing);
  for (const [key, seat] of candidates) {
    if (!connected() || performance.now() - start >= HINT_WINDOW_MS) return;
    const control = seat.control;
    const current = () => connected() && performance.now() - start < HINT_WINDOW_MS && seats.get(key) === seat &&
      seat.control === control && !seat.handedOff && !seat.terminalizing && seat.handle.status() === "running";
    try {
      if (!control || !current()) continue;
      const capabilities = JSON.parse(await call(control, { op: "version" }, CONTROL_LIMIT)) as { ok?: boolean; retryAfterManagerRecovery?: boolean };
      if (capabilities?.ok === true && capabilities.retryAfterManagerRecovery === true && current()) {
        await call(control, { op: "retry-after-manager-recovery" }, CONTROL_LIMIT);
      }
    } catch { /* The seat keeps its own retry schedule. */ }
    await delay(HINT_SPACING_MS, undefined, { ref: false });
  }
}
