import { join } from "node:path";
import { withIdpSessionDir } from "@cotal-ai/auth";
import { homeCotalDir, resolveControlTarget, type UpdateAdmission } from "@cotal-ai/workspace";
import { askManager } from "@cotal-ai/workspace/control";
import { pendingHostedWorkflow, queryDaemon } from "./client.js";
import { daemonPaths } from "./endpoint.js";
import { installedDaemonIdentity, preflightInstalledDaemon } from "./install.js";
import { serviceNodeTooOld } from "./service-own-node.js";
import { observeUpdateDaemon, sameUpdateDaemon } from "./update-lifetime.js";
import { whileWorkerSwitches } from "./update-switch-wait.js";
import { processBirth } from "./lifetime.js";
import { withStartupReceiptForUpdate } from "./startup-recovery.js";
import { observeService, serviceDownReason } from "./update-service-down.js";
import { linuxUpdateStopConsent, usesHostedGenerationWatcher, waitForHostedHandoff, waitForLegacySeats } from "./update-watcher-admission.js";

export interface ExecutionPreinstallRequest {
  readonly v: 1;
  readonly nonce: string;
  readonly installedEntry: string;
  readonly daemonArgv: readonly string[];
  readonly retainHosted?: true;
  readonly stopAgents?: true;
  /** The updater reads what the new version leaves to do for a service that was already down. */
  readonly serviceDown?: true;
  readonly flags: Record<string, unknown>;
}

export const independentServiceAdmissionReason = "the running daemon belongs to another installation or has no recorded service; it and its Managers were left running";

/** Read-only target policy. Unknown custody permits software publication, never a destructive restart.
 *  Only an update that puts the new version beside the running one asks for it. */
export async function readExecutionPreinstall(request: ExecutionPreinstallRequest) {
  const watched = usesHostedGenerationWatcher(true);
  const daemon = await observeUpdateDaemon();
  const tooOld = serviceNodeTooOld({ state: join(homeCotalDir(), "daemon") }, request.daemonArgv, daemon && `/proc/${daemon.pid}/exe`);
  if (tooOld) throw tooOld;
  let admission: UpdateAdmission;
  const deferred = (reason: string): Extract<UpdateAdmission, { disposition: "deferred" }> => ({ disposition: "deferred", occupied: null, hostedSpaces: [], reason: reason.slice(0, 2000) });
  try {
    const state = { state: join(homeCotalDir(), "daemon") };
    const down = !daemon && !request.stopAgents && process.env.COTAL_AUTO_UPDATE !== "1" ? (await observeService(state, request.daemonArgv)).unitSha256 : undefined;
    const recorded = down ? undefined : await withStartupReceiptForUpdate(state, () => preflightInstalledDaemon(state, undefined, request.daemonArgv));
    if (down) {
      // It didn't start before, so an update that waits for it could never end well. The new version starts it once everything else is done.
      admission = { ...deferred(serviceDownReason), serviceDown: { unitSha256: down, ...(request.serviceDown ? { parentReports: true as const } : {}) } };
    } else if (!daemon) {
      // No daemon runs, so nothing is hosted and nothing can be interrupted. The installed lifecycle
      // goes on to start a recorded service, or to report why it stays stopped.
      admission = { disposition: "restart-empty", occupied: 0, hostedSpaces: [] };
    } else if (!recorded || !installedDaemonIdentity(state, undefined, request.daemonArgv).same) {
      admission = deferred(independentServiceAdmissionReason);
    } else {
      const reply = await queryDaemon({ paths: daemonPaths() });
      if (!reply.ok) throw new Error(`daemon custody is unavailable: ${reply.error.message}`);
      if (reply.result.pid !== daemon.pid) throw new Error("daemon status differs from its authenticated lifetime");
      if (!Array.isArray(reply.result.managers)) throw new Error("hosted Manager inventory is unknown");
      const active = reply.result.managers.filter(manager => manager.pid !== undefined);
      const hostedSpaces = active.map(manager => manager.space);
      if (watched && reply.result.hostedHandoff === true && request.retainHosted === true) {
        if (!sameUpdateDaemon(daemon, await observeUpdateDaemon())) throw new Error("machine daemon lifetime changed during target admission");
        return { daemon, hostedSpaces, occupied: 0, admission: { disposition: "retain-hosted", occupied: null, hostedSpaces } as const };
      }
      if (watched && reply.result.hostedHandoff === true) {
        admission = { ...deferred(waitForHostedHandoff), hostedSpaces };
        if (!sameUpdateDaemon(daemon, await observeUpdateDaemon())) throw new Error("machine daemon lifetime changed during target admission");
        return { daemon, hostedSpaces, occupied: 0, admission };
      }
      const workflow = active.length ? await whileWorkerSwitches(daemonPaths(), () => pendingHostedWorkflow(daemonPaths())) : undefined;
      if (workflow) {
        if (!sameUpdateDaemon(daemon, await observeUpdateDaemon())) throw new Error("machine daemon lifetime changed during target admission");
        return { daemon, hostedSpaces: active.map(manager => manager.space), occupied: 0, admission: { ...deferred(workflow), hostedSpaces: active.map(manager => manager.space) } };
      }
      const inventory: Extract<UpdateAdmission, { disposition: "consent-stop" }>["inventory"][number][] = [];
      let occupied = 0;
      for (const manager of active) {
        if (!manager.instanceId) throw new Error(`Manager ${manager.space} has no verified instance identity`);
        const instanceId = manager.instanceId;
        const birth = processBirth(manager.pid!);
        if (!birth) throw new Error(`Manager ${manager.space} lifetime is unreadable`);
        await withIdpSessionDir(homeCotalDir(), async () => {
          const target = await resolveControlTarget({ space: manager.space }, "control-caller-privileged", instanceId, { onRefusal: "throw", readOnly: true });
          const client = { versionSkew: (text: string) => text, roster: async () => [] };
          const status = await askManager(client, manager.space, target.server, "managerStatus", undefined, target.auth, "owner", 3000, { instanceId });
          if (!status.ok) throw new Error(status.error ?? `Manager ${manager.space} did not answer`);
          if ((status.data as { instanceId?: unknown }).instanceId !== instanceId || processBirth(manager.pid!) !== birth) throw new Error(`Manager ${manager.space} identity changed`);
          const count = (status.data as { agentCount?: unknown }).agentCount;
          if (!Number.isSafeInteger(count) || (count as number) < 0) throw new Error(`Manager ${manager.space} work count is unknown`);
          occupied += count as number;
          // The watching daemon checks live occupancy
          // again before restart, so an exact agent list cannot affect this admission.
          if (count === 0 || watched && !linuxUpdateStopConsent(request.stopAgents)) return;
          const rows = await askManager(client, manager.space, target.server, "ps", undefined, target.auth, "owner", 3000, { instanceId });
          const agents = rows.data as { name: string; id: string; lifecycleUid: string }[];
          if (!rows.ok || !Array.isArray(agents) || agents.length !== count || agents.some(agent => !agent || [agent.name, agent.id, agent.lifecycleUid].some(value => typeof value !== "string" || !value))) throw new Error(`Manager ${manager.space} exact work inventory is unavailable`);
          inventory.push({ space: manager.space, instanceId, agents: agents.map(({ name, id, lifecycleUid }) => ({ name, id, lifecycleUid })) });
        });
      }
      admission = occupied === 0 ? { disposition: "restart-empty", occupied: 0, hostedSpaces }
        : watched && !linuxUpdateStopConsent(request.stopAgents) ? { ...deferred(waitForLegacySeats), occupied, hostedSpaces }
        : { disposition: "consent-stop", occupied, hostedSpaces, inventory };
    }
  } catch (error) {
    admission = deferred(`machine daemon custody could not be checked: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!sameUpdateDaemon(daemon, await observeUpdateDaemon())) throw new Error("machine daemon lifetime changed during target admission");
  // Released updaters (0.165.4 to 0.168.0) refuse a receipt whose `occupied` is not a non-negative
  // integer and read nothing else from it. The admission carries the unknown count.
  return { daemon, hostedSpaces: admission.hostedSpaces, occupied: admission.occupied ?? 0, admission };
}
