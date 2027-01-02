/** A completed child can explain its own failure. A timeout or another supervisor outcome replaces that explanation. */
export function handoffAttemptResult<T extends { checkRefusal?: unknown }>(attempt: T, result: string, childEnded: boolean) {
  return { ...attempt, result, checkRefusal: childEnded ? attempt.checkRefusal : undefined };
}

/** The native Windows runner records this result only after the child exits and its job drains. */
export function windowsUpdaterExitResult<T extends { checkRefusal?: unknown }>(attempt: T, code: number) {
  return handoffAttemptResult(attempt, `Windows automatic update refused: updater exited with ${code}; inspect update-attempt.log; retrying automatically`, true);
}
