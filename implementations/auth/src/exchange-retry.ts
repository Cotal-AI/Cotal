// The second attempt of `cotal agent-bearer`'s exchange. It imports nothing and is not listed in the
// package's exports, so the bearer command stays free of package roots and the limits are plain
// arguments a test can shorten.

export interface ExchangeLimits {
  /** Time one attempt may take before it is aborted. */
  attemptMs: number;
  /** Time from the start of the first attempt to the end of the last. */
  budgetMs: number;
  /** The least time a second attempt may be given; with less left there is no second attempt. */
  minLeftMs: number;
  /** The pause before a second attempt that follows a timeout. */
  waitMs: () => number;
  /** The longest `Retry-After`, in whole seconds, that a 503 may name and still be waited out. */
  retryAfterCapSeconds: number;
}

/** The pause a 503 asks for: its `Retry-After` when that is whole seconds from 1 to the cap. A date,
 *  0, a fraction, text, an absent header and a longer wait give none. */
function retryAfterPauseMs(res: Response, capSeconds: number): number | undefined {
  const value = res.status === 503 ? res.headers.get("retry-after") : null;
  if (value === null || !/^[0-9]{1,8}$/.test(value)) return undefined;
  const seconds = Number(value);
  return seconds >= 1 && seconds <= capSeconds ? seconds * 1000 : undefined;
}

/** `AbortSignal.timeout` refuses anything but a whole number of milliseconds, and the limits and the
 *  pause may be fractions (the pause is random). */
const wholeMs = (ms: number): number => Math.max(1, Math.floor(ms));

/** The reason Node gives for a failed request, as `ETIMEDOUT`. Its message is "fetch failed" for all of them. */
export function failureCode(e: unknown): string | undefined {
  const code = (e as { cause?: { code?: unknown } } | null | undefined)?.cause?.code;
  return typeof code === "string" && /^[A-Z0-9_]+$/.test(code) ? code : undefined;
}

/** Nobody answered: the attempt ran out of its time, or its connection did, which has a limit of its own. */
const unanswered = (e: unknown): boolean => (e as { name?: unknown } | null | undefined)?.name === "TimeoutError"
  || ["UND_ERR_CONNECT_TIMEOUT", "ETIMEDOUT"].includes(failureCode(e) ?? "");

/** Run `attempt`, and once more when nobody answered the first attempt or its connection, or when the
 *  answer was 503 with a usable `Retry-After`. That is one retry in all: whatever the second attempt
 *  does is the result. Any other answer and any other failure (a refused or reset connection, a
 *  caller's abort) ends after one attempt. The second attempt gets what is left of the budget when
 *  that is under one attempt, and there is none when the pause and the minimum do not fit. */
export async function exchangeWithRetry(attempt: (signal: AbortSignal) => Promise<Response>, limits: ExchangeLimits): Promise<Response> {
  const started = Date.now();
  let first: Response | undefined;
  let timeout: unknown;
  try {
    first = await attempt(AbortSignal.timeout(wholeMs(limits.attemptMs)));
  } catch (e) {
    if (!unanswered(e)) throw e;
    timeout = e;
  }
  const pause = first === undefined ? Math.ceil(limits.waitMs()) : retryAfterPauseMs(first, limits.retryAfterCapSeconds);
  const left = pause === undefined ? 0 : limits.budgetMs - (Date.now() - started) - pause;
  if (pause === undefined || left < limits.minLeftMs) {
    if (first !== undefined) return first;
    throw timeout;
  }
  await first?.body?.cancel().catch(() => {});
  await new Promise<void>((done) => setTimeout(done, pause));
  return attempt(AbortSignal.timeout(wholeMs(Math.min(limits.attemptMs, left))));
}
