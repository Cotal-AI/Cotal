/**
 * One connector writer at a time, for the agent hosts this service runs.
 *
 * - A launch reconciles the connectors before it starts (`reconcile`). Launches share one reconcile, also with one that runs ahead of them.
 * - A local repair (`repair`) waits for a running reconcile, and later launches wait for it.
 * - A repair one account asked for (`repairFor`) also waits for a running reconcile. While it runs, a launch for
 *   one of the account's spaces joins it. A launch for any other space waits for it to end and then runs its own
 *   reconcile, so it never waits on, or takes, that account's result.
 *
 * Running agent hosts never hold a repair back: every connector write publishes a new copy beside the one they
 * run from (`@cotal-ai/workspace` connector retention), and they keep theirs until they restart.
 */

/** The account repair `repairFor` refuses, with the code the service answers. */
export class ConnectorRepairRefusal extends Error {
  constructor(readonly code: "GENERATION_PENDING", message: string) { super(message); }
}

export interface ConnectorWriter {
  busy(): boolean;
  /** Reconcile before launching the agent host of `space`, or ahead of any launch. */
  reconcile(space?: string): Promise<void>;
  /** Local repair. If supplied, check `needed` while taking the writer slot. */
  repair(needed?: () => boolean): Promise<void>;
  /** The repair one account asked for. `updating` reads whether an update is in progress, which refuses it, and
   *  nothing runs. */
  repairFor(spaces: readonly string[], updating: () => boolean): Promise<void>;
}

export function connectorWriter(run: { readonly reconcile: () => Promise<void>; readonly repair: () => Promise<void> }): ConnectorWriter {
  let task: Promise<void> | undefined;
  let account: { readonly spaces: ReadonlySet<string>; readonly done: Promise<void> } | undefined;
  /** Start `work` as the one writer. Both marks clear in its own `finally`, before anything waiting on it resumes. */
  const hold = (work: () => Promise<void>, spaces?: ReadonlySet<string>): Promise<void> => {
    const next: Promise<void> = work().finally(() => {
      if (task === next) task = undefined;
      if (account?.done === next) account = undefined;
    });
    task = next;
    if (spaces) account = { spaces, done: next };
    return next;
  };
  return {
    busy: () => task !== undefined,
    async reconcile(space) {
      while (account && !(space !== undefined && account.spaces.has(space))) await account.done.catch(() => undefined);
      return task ?? hold(run.reconcile);
    },
    async repair(needed) {
      while (task) await task.catch(() => undefined);
      if (needed && !needed()) return;
      return hold(run.repair);
    },
    async repairFor(spaces, updating) {
      const own = new Set(spaces);
      while (task) await task.catch(() => undefined);
      // From here to `hold`, nothing awaits: no launch can start or end between the check and the hold.
      if (updating()) throw new ConnectorRepairRefusal("GENERATION_PENDING", "an update is in progress, so the connectors were not set up");
      return hold(run.repair, own);
    },
  };
}
