export interface StopRequests {
  /** Settles when SIGTERM or SIGINT first arrives. */
  readonly requested: Promise<void>;
  isRequested(): boolean;
  /** Run `stop` for the first signal, at once when one already arrived. */
  take(stop: () => void): void;
  release(): void;
}

/** Listen for SIGTERM and SIGINT from now on, so a stop that lands before the serve loop installs its own
 *  handling is kept instead of ending the process by signal. A second signal gets the default action. */
export function holdStopRequests(): StopRequests {
  let seen = false;
  let taker: (() => void) | undefined;
  let settle!: () => void;
  const requested = new Promise<void>((resolve) => { settle = resolve; });
  const release = (): void => { process.off("SIGTERM", fire); process.off("SIGINT", fire); };
  function fire(): void { release(); seen = true; settle(); taker?.(); }
  process.on("SIGTERM", fire);
  process.on("SIGINT", fire);
  return {
    requested,
    isRequested: () => seen,
    take: (stop) => { if (seen) stop(); else taker = stop; },
    release,
  };
}
