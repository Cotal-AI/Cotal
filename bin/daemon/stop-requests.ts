export interface StopRequests {
  /** Settles when SIGTERM or SIGINT first arrives. */
  readonly requested: Promise<void>;
  isRequested(): boolean;
  /** Run `stop` for the first signal, at once when one already arrived. */
  take(stop: (signal: "SIGINT" | "SIGTERM") => void): void;
  release(): void;
}

/** Listen for SIGTERM and SIGINT from now on, so a stop that lands before the serve loop installs its own
 *  handling is kept instead of ending the process by signal. A second signal gets the default action. */
export function holdStopRequests(): StopRequests {
  let seen: "SIGINT" | "SIGTERM" | undefined;
  let taker: ((signal: "SIGINT" | "SIGTERM") => void) | undefined;
  let settle!: () => void;
  const requested = new Promise<void>((resolve) => { settle = resolve; });
  const release = (): void => { process.off("SIGTERM", onTerm); process.off("SIGINT", onInt); };
  function fire(signal: "SIGINT" | "SIGTERM"): void { release(); seen = signal; settle(); taker?.(signal); }
  const onTerm = () => fire("SIGTERM"), onInt = () => fire("SIGINT");
  process.on("SIGTERM", onTerm);
  process.on("SIGINT", onInt);
  return {
    requested,
    isRequested: () => seen !== undefined,
    take: (stop) => { if (seen) stop(seen); else taker = stop; },
    release,
  };
}
