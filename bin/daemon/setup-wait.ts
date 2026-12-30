import { pause } from "./cancelled.js";
import type { SetupStep } from "./setup.js";

const WAIT_REPORT_MS = 10_000;
/** The last one stays. */
const ASK_AGAIN_MS = [2_000, 5_000, 10_000, 30_000];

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

/**
 * Ask until something answers, for a person at a terminal, who can stop it with Ctrl+C. `silent` says what did not answer.
 * Without that person the first answer counts. `waited` is whether anything was asked again.
 */
export async function askUntilAnswered<T>(
  opts: { readonly keepAsking?: boolean; readonly signal?: AbortSignal; readonly report: (line: string, progress?: SetupStep) => void },
  step: SetupStep["step"],
  ask: () => Promise<T>,
  silent: (answer: T) => string | undefined,
  delays: readonly number[] = ASK_AGAIN_MS,
): Promise<{ readonly answer: T; readonly waited: boolean }> {
  for (let asked = 0; ; asked++) {
    const answer = await ask(), what = silent(answer);
    if (!opts.keepAsking || what === undefined) return { answer, waited: asked > 0 };
    const detail = asked ? "still no answer, asking again" : `${what}. Cotal asks again until it answers. Press Ctrl+C to stop.`;
    opts.report(`${step}: ${detail}`, { step, outcome: "waiting", detail });
    await pause(delays[Math.min(asked, delays.length - 1)]!, opts.signal);
  }
}
