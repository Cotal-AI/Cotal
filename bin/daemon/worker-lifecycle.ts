import { homeCotalDir } from "@cotal-ai/workspace";
import { followAppNode } from "./app-service-node.js";
import { automaticUpdates } from "./auto-update.js";
import { watchDaemonGeneration } from "./generation.js";
import { HostedWorkflowsActive } from "./manager-children.js";
import { askUntilKnown } from "./ownership.js";
import { keepProgramCache } from "./program-cache.js";
import { clearOldRuntimes } from "./old-runtimes-watch.js";
import { automaticUpdateOutsideDaemon } from "./update-scope.js";
import { readWorkerTicket, serveWorkerProcess } from "./worker-process.js";
import type { DaemonPaths } from "./endpoint.js";
import { holdUpdateForRetainStop } from "./retain-admission.js";

export async function runNativeDaemonWorker(paths: DaemonPaths, home: string | undefined, version: string, unit: string): Promise<void> {
  const ticket = readWorkerTicket(unit, version);
  const log = (line: string) => process.stderr.write(`${line}\n`);
  let updates: ReturnType<typeof automaticUpdates> | undefined;
  let stopWatching: (() => void) | undefined;
  let appNode: ReturnType<typeof followAppNode> | undefined;
  let oldRuntimes: ReturnType<typeof clearOldRuntimes> | undefined;
  let asking = new AbortController();
  const retainUpdate = holdUpdateForRetainStop(() => updates);
  try {
    await serveWorkerProcess({ paths, sessionDir: home, version, independentManagerUnits: true, log,
      updateStatus: () => updates?.status() ?? { current: version, automatic: false, failures: 0, lastResult: "starting" },
      updateCheck: async () => { if (!updates) throw new Error("Update controller is starting."); return updates.check(); },
      serviceNodeNotice: () => appNode?.notice(),
    }, home ?? homeCotalDir(), ticket, {
      start(worker, activate, observeDiskFull, askOwner) {
        // The owner can be of an older version than this worker, so each version makes its own.
        if (home === undefined) {
          void keepProgramCache(log);
          appNode = followAppNode(paths, version, log);
          oldRuntimes = clearOldRuntimes(paths, homeCotalDir(), log);
        }
        let owned: boolean | "pending" = "pending";
        asking = new AbortController();
        void askUntilKnown(askOwner, asking.signal).then(answer => { if (answer !== "unknown") owned = answer === "owned"; });
        const workflowWait = async () => {
          try { await worker.generationSeats(); }
          catch (error) { if (error instanceof HostedWorkflowsActive) return error.message; throw error; }
        };
        updates = automaticUpdates({ version, rollingWorker: true, eligible: () => home === undefined && owned, prepare: async () => {}, workflowWait, abort: async () => {}, report: log }, observeDiskFull);
        stopWatching = watchDaemonGeneration(version, async next => {
          if (await askOwner() !== "owned") throw new Error("no verified native launch marker; automatic activation is unavailable");
          if (updates?.updating() && !automaticUpdateOutsideDaemon()) throw new Error("this daemon's update is still finishing");
          await activate(next);
        }, log, (next, reason, meta) => worker.generationPending(next, reason, meta), true, workflowWait, retainUpdate.held);
      },
      holdRetainStop: retainUpdate.hold,
      async pause() { asking.abort(); appNode?.close(); oldRuntimes?.close(); appNode = oldRuntimes = undefined; stopWatching?.(); stopWatching = undefined; await updates?.close(); updates = undefined; },
    });
  } finally { asking.abort(); appNode?.close(); oldRuntimes?.close(); stopWatching?.(); await updates?.close(); }
}
