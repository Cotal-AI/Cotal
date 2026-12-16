import { SteerRefused, type SteerDispatcher } from "@cotal-ai/connector-core";

/**
 * Why Jcode seats do not advertise or serve `steer` (SPEC 13.22).
 *
 * Jcode's Harness API `soft_interrupt` carries `session_id` and `client_id` with no expected-turn
 * guard: when the targeted turn ends while `soft_interrupt` is in flight, Jcode's daemon promotes
 * it into a new turn (`should_start_idle_soft_interrupt` / `start_processing_message`,
 * `point: "turn_start"`), and a new turn started before reactive `cancel_soft_interrupts` arrives
 * drains the shared `soft_interrupt_queue` into the wrong turn.
 */
export const JCODE_STEER_UNSUPPORTED =
  "Jcode's soft_interrupt has no expected-turn guard, so a steer racing a turn boundary can start a new turn or enter the next one";

/** Truthful unimplemented `steer` dispatcher for a Jcode seat. */
export function jcodeSteer(): SteerDispatcher<never> {
  return {
    unsupported: () => JCODE_STEER_UNSUPPORTED,
    steerTarget: () => {
      throw new SteerRefused(JCODE_STEER_UNSUPPORTED);
    },
    steer: async () => {
      throw new SteerRefused(JCODE_STEER_UNSUPPORTED);
    },
  };
}
