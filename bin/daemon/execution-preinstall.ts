import { join } from "node:path";
import { answeredUpdateExchange, unansweredUpdateExchange, withIdpSessionDir } from "@cotal-ai/auth";
import { homeCotalDir, resolveControlTarget, type UpdateAdmission } from "@cotal-ai/workspace";
import { askManager } from "@cotal-ai/workspace/control";
import { pendingHostedWorkflow, queryDaemon } from "./client.js";
import { daemonPaths } from "./endpoint.js";
import { installedDaemonIdentity, preflightInstalledDaemon } from "./install.js";
import { observeUpdateDaemon, sameUpdateDaemon } from "./update-lifetime.js";
import { processBirth } from "./lifetime.js";
import { withStartupReceiptForUpdate } from "./startup-recovery.js";
import { linuxUpdateStopConsent, usesHostedGenerationWatcher, waitForHostedHandoff, waitForLegacySeats } from "./update-watcher-admission.js";

export interface ExecutionPreinstallRequest {
  readonly v: 1;
  readonly nonce: string;
  readonly installedEntry: string;
  readonly daemonArgv: readonly string[];
  readonly retainHosted?: true;
  readonly stopAgents?: true;
  readonly flags: Record<string, unknown>;
}

/** The refusal for a Manager whose custody read got no usable reply, or undefined for every other failure.
 *  Released updaters read the v1 receipt's integer count, so no receipt can carry this unknown count safely. */
export function unknownCustodyRefusal(error: unknown, manager: { readonly space: string; readonly instanceId: string }): string | undefined {
  if (unansweredUpdateExchange(error) === undefined && answeredUpdateExchange(error) === undefined) return undefined;
  return `Custody could not be verified for Manager ${manager.instanceId} in ${manager.space}. This updater cannot safely continue.`;
}

class UnknownCustody extends Error {}

export const independentServiceAdmissionReason = "the running daemon belongs to another installation or has no recorded service; it and its Managers were left running";

/** Read-only target policy. A Manager whose custody read got no usable reply refuses the update before publication;
 *  other unknown custody permits software publication, never a destructive restart. */
export async function readExecutionPreinstall(request: ExecutionPreinstallRequest) {
  const daemon = await observeUpdateDaemon();
  let admission: UpdateAdmission;
  const deferred = (reason: string): Extract<UpdateAdmission, { disposition: "deferred" }> => ({ disposition: "deferred", occupied: null, hostedSpaces: [], reason: reason.slice(0, 2000) });
  try {
    const state = { state: join(homeCotalDir(), "daemon") };
    const recorded = await withStartupReceiptForUpdate(state, () => preflightInstalledDaemon(state, undefined, request.daemonArgv));
    if (!daemon) {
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
      if (usesHostedGenerationWatcher() && reply.result.hostedHandoff === true && request.retainHosted === true) {
        if (!sameUpdateDaemon(daemon, await observeUpdateDaemon())) throw new Error("machine daemon lifetime changed during target admission");
        return { daemon, hostedSpaces, occupied: 0, admission: { disposition: "retain-hosted", occupied: null, hostedSpaces } as const };
      }
      if (usesHostedGenerationWatcher() && reply.result.hostedHandoff === true) {
        admission = { ...deferred(waitForHostedHandoff), hostedSpaces };
        if (!sameUpdateDaemon(daemon, await observeUpdateDaemon())) throw new Error("machine daemon lifetime changed during target admission");
        return { daemon, hostedSpaces, occupied: 0, admission };
      }
      const workflow = active.length ? await pendingHostedWorkflow(daemonPaths()) : undefined;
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
          if (count === 0 || usesHostedGenerationWatcher() && !linuxUpdateStopConsent(request.stopAgents)) return;
          const rows = await askManager(client, manager.space, target.server, "ps", undefined, target.auth, "owner", 3000, { instanceId });
          const agents = rows.data as { name: string; id: string; lifecycleUid: string }[];
          if (!rows.ok || !Array.isArray(agents) || agents.length !== count || agents.some(agent => !agent || [agent.name, agent.id, agent.lifecycleUid].some(value => typeof value !== "string" || !value))) throw new Error(`Manager ${manager.space} exact work inventory is unavailable`);
          inventory.push({ space: manager.space, instanceId, agents: agents.map(({ name, id, lifecycleUid }) => ({ name, id, lifecycleUid })) });
        }).catch((error: unknown) => {
          const refusal = unknownCustodyRefusal(error, { space: manager.space, instanceId });
          throw refusal ? new UnknownCustody(refusal) : error;
        });
      }
      admission = occupied === 0 ? { disposition: "restart-empty", occupied: 0, hostedSpaces }
        : usesHostedGenerationWatcher() && !linuxUpdateStopConsent(request.stopAgents) ? { ...deferred(waitForLegacySeats), occupied, hostedSpaces }
        : { disposition: "consent-stop", occupied, hostedSpaces, inventory };
    }
  } catch (error) {
    if (error instanceof UnknownCustody) throw error;
    admission = deferred(`machine daemon custody could not be checked: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!sameUpdateDaemon(daemon, await observeUpdateDaemon())) throw new Error("machine daemon lifetime changed during target admission");
  // Released updaters (0.165.4 to 0.168.0) refuse a receipt whose `occupied` is not a non-negative
  // integer and read nothing else from it. The admission carries the unknown count.
  return { daemon, hostedSpaces: admission.hostedSpaces, occupied: admission.occupied ?? 0, admission };
}
