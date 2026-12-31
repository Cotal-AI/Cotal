import { parsePrincipalKey, principalKey, type EpCaller } from "@cotal-ai/core";

/** The sign-in that a hosted Manager's requests name. */
export interface ManagerSignIn { owner: string; signInActor?: string }

/** The actor of a run's driver, as `runDriverCaller` derives it. */
const RUN_DRIVER = /^wf_[0-9a-f]{12}$/;

/** The starter the sign-in service stores for an agent it enrolls for this Manager (SPEC 13.6): who started the run
 *  that asked, else the caller that asked, else the Manager's own sign-in. */
export function enrolledStarter(signIn: ManagerSignIn, asked: { caller?: EpCaller; runStarter?: EpCaller } | undefined): string | undefined {
  const starter = asked?.runStarter ?? asked?.caller;
  if (starter) return principalKey(starter.owner, starter.actor).key;
  return signIn.signInActor === undefined ? undefined : principalKey(signIn.owner, signIn.signInActor).key;
}

/** Whether the service's starter is the one an agent's record means. `signIn` is set where the service enrolls the
 *  agents. The records of 0.255.1 and older name a run there instead of who started it, and no one for a start of the
 *  Manager's own. The service answers for the exact lifecycle, so a run's record accepts a starter of its owner. It
 *  never stores a run itself. */
export function sameStarter(recorded: string | undefined, current: string | undefined, signIn: ManagerSignIn | undefined): boolean {
  if (recorded === current) return true;
  if (signIn === undefined || current === undefined) return false;
  if (recorded === undefined) return current === enrolledStarter(signIn, undefined);
  const run = parsePrincipalKey(recorded), starter = parsePrincipalKey(current);
  return run !== null && starter !== null && RUN_DRIVER.test(run.actor) && !RUN_DRIVER.test(starter.actor) && starter.owner === run.owner;
}
