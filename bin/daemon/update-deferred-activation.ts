import { dirname } from "node:path";
import { claimGlobalNpmUpdateLock, claimUpdateClosureAccess, CommandFailure, deferredUpdateActivation, isWorkflowUpdateWait, recordUpdateActivation, type UpdateAdmission } from "@cotal-ai/workspace";
import { observeExecutionVersion, selectExecutionProgram } from "../cotal.js";
import { managerViaDaemon, queryDaemon } from "./client.js";
import { daemonPaths } from "./endpoint.js";
import { targetExecutionPreinstall } from "./execution-preinstall-client.js";
import { daemonServeArgv, restartInstalled } from "./install.js";
import { legacyMachineConnectionNotice, legacyMachineConnectionVersion, waitForInstalledDaemonGeneration } from "./update-generation.js";
import { whileWorkerSwitches } from "./update-switch-wait.js";
import { assertUpdateDaemon, observeUpdateDaemon, sameUpdateDaemon } from "./update-lifetime.js";
import { legacyStopConsentHint, linuxUpdateStopConsent, waitForLegacySeats } from "./update-watcher-admission.js";

export const declinedAgentStop = "running agents were not stopped; save their work and run `cotal update --self --stop-agents` to activate";

type ConsentStop = Extract<UpdateAdmission, { disposition: "consent-stop" }>;

function reportPending(reason: string): true {
  console.log(isWorkflowUpdateWait(reason) ? reason : `machine daemon activation is still waiting: ${reason}`);
  return true;
}

function pendingActivation(entry: string, version: string, strict = false): string | undefined {
  try { return deferredUpdateActivation(entry, version); }
  catch (error) {
    if (strict) throw error;
    reportPending("the deferred activation record could not be read. The record was left unchanged.");
    return undefined;
  }
}

/** Retry a daemon activation that a completed update left pending, without reinstalling packages. */
export async function activateDeferredUpdate(entry: string, version: string, flags: Record<string, unknown>, stopAgents: (plan: ConsentStop) => Promise<boolean | string>, workflowOnly = false): Promise<boolean> {
  const consent = linuxUpdateStopConsent(flags["stop-agents"]);
  const pending = pendingActivation(entry, version, consent);
  if ((!pending && !consent) || workflowOnly && (!pending || !isWorkflowUpdateWait(pending))) return false;
  if (consent && !pending) {
    const daemon = await observeUpdateDaemon();
    if (!daemon) return false;
    const status = await queryDaemon({ paths: daemonPaths() });
    if (status.ok && status.result.pid === daemon.pid && status.result.version === version) return false;
  }
  const report = (reason: string): true => {
    if (isWorkflowUpdateWait(reason)) { console.log(reason); return true; }
    if (consent) throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", reason);
    if (process.platform === "linux" && reason === waitForLegacySeats) { console.log(legacyStopConsentHint); return true; }
    return reportPending(reason);
  };
  const installation = dirname(dirname(entry));
  let releaseGlobal: (() => void) | undefined;
  let restarting = false;
  let stopping = false;
  try {
    releaseGlobal = claimGlobalNpmUpdateLock(dirname(installation), {
      waitMs: 10 * 60_000, renew: true,
      onWait: () => console.log("Waiting for another updater to release npm's global root"),
    });
    if (!consent && !pendingActivation(entry, version)) return false;
    const unchanged = () => observeExecutionVersion(installation) === version;
    if (!unchanged()) return report("the installed release changed during the update. Retry `cotal update --self`.");
    const clearConfirmed = (restarted = false) => {
      const release = claimUpdateClosureAccess();
      try {
        if (!unchanged()) return report("the installed release changed during activation. Retry `cotal update --self`.");
        if (pendingActivation(entry, version)) recordUpdateActivation(entry, version);
        if (restarted) console.log(`machine daemon: activated installed Cotal ${version}`);
        return true;
      } finally { release(); }
    };

    // Managers can need the closure barrier to finish a launch during admission or startup.
    const target = selectExecutionProgram(installation);
    const { admission, daemon } = await targetExecutionPreinstall(target.root, entry, daemonServeArgv(undefined), flags);
    if (!consent && !pendingActivation(entry, version)) return false;
    if (admission.disposition === "deferred" && !admission.serviceDown) {
      if (isWorkflowUpdateWait(admission.reason)) recordUpdateActivation(entry, version, admission.reason);
      return report(admission.reason);
    }
    if (!daemon) return false; // The reader proved absence. Use the guarded, enabled-only start.
    const paths = daemonPaths();
    const status = await queryDaemon({ paths });
    if (!status.ok) return report(status.error.message);
    if (status.result.pid !== daemon.pid) return report("the running daemon changed before activation. Retry `cotal update --self`.");
    assertUpdateDaemon(daemon, paths);
    if (status.result.version === version) return clearConfirmed();
    if (admission.disposition === "retain-hosted") {
      clearConfirmed();
      if (consent) await waitForInstalledDaemonGeneration(version, { installed: () => true, quiet: true });
      return true;
    }
    if (admission.disposition === "consent-stop") {
      stopping = true;
      const reason = await stopAgents(admission);
      if (typeof reason === "string") { recordUpdateActivation(entry, version, reason); return report(reason); }
      if (!reason) return report(declinedAgentStop);
      stopping = false;
    }
    assertUpdateDaemon(daemon, paths);
    try {
      await whileWorkerSwitches(paths, () => managerViaDaemon({ paths }, { op: "managers-prepare-restart" }));
      assertUpdateDaemon(daemon, paths);
      if (!consent && !pendingActivation(entry, version)) return false;
      if (!unchanged()) return report("the installed release changed during the update. Retry `cotal update --self`.");
      restarting = true;
      await restartInstalled(paths, undefined, false, version);
      await waitForInstalledDaemonGeneration(version, { installed: () => true, quiet: true });
      const confirmed = clearConfirmed(true);
      if (legacyMachineConnectionVersion(status.result.version)) console.log(legacyMachineConnectionNotice);
      return confirmed;
    } catch (error) {
      if (error instanceof CommandFailure && error.native?.code === "SEATS_ACTIVE") return report(declinedAgentStop);
      throw error;
    } finally {
      if (sameUpdateDaemon(daemon, await observeUpdateDaemon(paths).catch(() => undefined))) {
        await managerViaDaemon({ paths }, { op: "managers-abort-restart" }).catch(() => {});
      }
    }
  } catch (error) {
    if (restarting || stopping || consent) throw error;
    if (error instanceof CommandFailure && error.native?.code === "GENERATION_PENDING" && error.remedy) {
      if (isWorkflowUpdateWait(error.remedy)) recordUpdateActivation(entry, version, error.remedy);
      return reportPending(error.remedy);
    }
    return reportPending(error instanceof Error ? error.message : String(error));
  } finally { releaseGlobal?.(); }
}
