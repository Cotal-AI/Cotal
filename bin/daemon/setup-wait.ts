import type { SetupStep } from "./setup.js";

const WAIT_REPORT_MS = 10_000;

/**
 * Run `work` and, while it is still pending, report one line every 10 seconds so a slow answer does
 * not look like a hang. The line carries the step's progress, so the app shows it the way the
 * terminal does. Nothing is added to the setup result.
 */
export async function reportWhileWaiting<T>(
  report: (line: string, progress?: SetupStep) => void,
  step: SetupStep["step"],
  waitingFor: string,
  work: () => Promise<T>,
  everyMs = WAIT_REPORT_MS,
): Promise<T> {
  let reports = 0;
  const timer = setInterval(() => {
    const detail = `${waitingFor} (${Math.round(++reports * everyMs / 1000)} s)`;
    report(`${step}: ${detail}`, { step, outcome: "running", detail });
  }, everyMs);
  try { return await work(); }
  finally { clearInterval(timer); }
}
