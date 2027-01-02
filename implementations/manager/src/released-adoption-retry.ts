export const RELEASED_RETRY_STEPS_MS = [1_000, 2_000, 5_000, 15_000, 30_000, 60_000, 120_000, 300_000] as const;
export const RELEASED_REFUSAL_STEPS_MS = [300_000, 900_000, 1_800_000, 3_600_000] as const;
export const RELEASED_LIMIT_STEPS_MS = [60_000, 120_000, 240_000, 300_000] as const;

/** What one try came to. `unknown` means that the service has no record of the agent, and is tried again as a refusal is.
 *  `limitedMs` is the wait a rate limit asked for, or 0 when it named none. */
export type ReleasedAdoptionOutcome = "done" | "retry" | "refused" | "unknown" | { limitedMs: number };

export function retryDelay(steps: readonly number[], failures: number): number {
  return steps[Math.min(failures, steps.length - 1)]!;
}

/** How to try again after validating a released agent failed. The error carries the service's answer as its cause. */
export function retainedRetry(error: unknown, space: string): ReleasedAdoptionOutcome {
  const cause = error instanceof Error ? error.cause : undefined;
  // The sign-in service's errors carry their status as `httpStatus`.
  const { status, httpStatus, retryAfterSeconds, body, code, outcome } = (cause ?? {}) as { status?: number; httpStatus?: number; retryAfterSeconds?: number; body?: { error?: unknown }; code?: string; outcome?: string };
  const answered = status ?? httpStatus;
  if (answered === 429) {
    const limitedMs = typeof retryAfterSeconds === "number" ? Math.ceil(retryAfterSeconds * 1000) : 0;
    return { limitedMs: Number.isFinite(limitedMs) ? Math.max(0, limitedMs) : 0 };
  }
  // The host can report a restart as 403. This answer still leaves the seat untouched.
  const restarting = answered === 403 && body?.error ===
    `the auth service for space "${space}" is momentarily unavailable (it detected a fault and is restarting); retry shortly`;
  if (typeof answered === "number" && answered >= 300 && answered < 500 && answered !== 408 && answered !== 425 && !restarting) return "refused";
  return code === "session-rejected" || (code === "expired" && outcome === "not-executed") ? "refused" : "retry";
}
