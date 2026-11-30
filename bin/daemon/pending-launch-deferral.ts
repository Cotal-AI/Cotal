export const pendingLaunchDeferral = "a hosted spawn is still in progress; run `cotal update` after it settles and its agents finish";

export const heldLaunchDeferralPrefix = "a hosted PTY launch is still held in space ";

export function isLaunchDeferral(reason: string | undefined): boolean {
  return reason === pendingLaunchDeferral || reason?.startsWith(heldLaunchDeferralPrefix) === true;
}
