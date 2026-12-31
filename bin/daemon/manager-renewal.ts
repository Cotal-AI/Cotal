import { endAgentsLeftIn } from "./left-agents.js";
import { readStaleManagerCleanup, staleCleanupDeps } from "./manager-cleanup-recovery.js";
import { removeStaleManagerRegistration } from "./manager-stale-cleanup.js";

/**
 * What this computer does when a space has ended its Manager together with the person's access, and the
 * person is back. The ended Manager leaves what a restart leaves: agents without a Manager, and a cleanup
 * record that names it. The agents end while the identity file still names that Manager, so a start that
 * is cut off there finds them again. The registration goes by the removal that every next start tries too.
 */
export function managerRenewal(home: string, space: string) {
  return {
    identityEnded: async (): Promise<void> => {
      const left = await endAgentsLeftIn(home, space);
      if (left) console.error(`! ${left.reason}. They lost their access to the space with the ended Manager.`);
    },
    identityReplaced: async (): Promise<void> => {
      const stale = readStaleManagerCleanup(home, space);
      if (!stale) return;
      const removal = await removeStaleManagerRegistration(stale, staleCleanupDeps(home, space));
      if (removal.state !== "removed") throw new Error(removal.message);
    },
  };
}
