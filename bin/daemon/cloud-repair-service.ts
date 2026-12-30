/** The service's own repair door: the account's requests run this service's Repair, through its own
 *  endpoint, as the app's Repair does, narrowed to the requesting account. */
import { appMutationBusy } from "./agent-app-admission.js";
import { createCloudRepair, type AccountScope, type CloudRepair } from "./cloud-repair.js";
import type { DaemonPaths } from "./endpoint.js";
import { applyRepair, planRepair } from "./repair.js";

/** What the door reads from the account computer: what each account may act on. */
interface AccountScopes { repairScope(key: string): AccountScope }

export function serviceCloudRepair(options: { readonly paths: DaemonPaths; readonly daemonHome: string | undefined; readonly version: string }, log: (line: string) => void, account: () => AccountScopes): CloudRepair {
  return createCloudRepair({
    plan: approved => planRepair(options, approved),
    apply: async (digest, consent, scope) => {
      let failure: unknown;
      const result = await applyRepair({ ...options, digest, consent, scope, onFailure: error => { failure = error; } });
      return { result, failure };
    },
    busy: () => appMutationBusy(options.paths),
  }, { log, scope: key => account().repairScope(key) });
}
