import { basename, dirname } from "node:path";
import { claimIdleGlobalUpdateRoot, deferredUpdateActivation, installationWriter, readUpdateRecovery } from "@cotal-ai/workspace";
import { managerViaDaemon, queryDaemon } from "./client.js";
import { daemonPaths } from "./endpoint.js";
import { installedGenerationVersion } from "./generation.js";
import { answeringAt, installedDaemonIdentity, restartInstalled } from "./install.js";
import { observeUpdateDaemon } from "./update-lifetime.js";
import { hostedLaunchesIdle } from "./update-launch-settlement.js";
import { pendingLaunchDeferral } from "./pending-launch-deferral.js";
import type { DaemonStatus } from "./protocol.js";

/** Prepared Manager status is fenced off. The daemon can still read each child's local IPC. */
function emptyPreparedRestart(status: DaemonStatus, fenced: DaemonStatus): boolean {
  if (status.pid !== fenced.pid || status.version !== fenced.version || !Array.isArray(status.managers) || !Array.isArray(fenced.managers)) return false;
  const active = fenced.managers.filter(manager => manager.pid !== undefined);
  const current = status.managers.filter(manager => manager.pid !== undefined);
  if (current.length !== active.length || !active.every(manager => current.some(row =>
    row.space === manager.space && row.pid === manager.pid && row.instanceId === manager.instanceId))) return false;
  const evidence = status.update?.restartEvidence;
  return evidence?.prepared === true && Array.isArray(evidence.managers) && evidence.managers.length === active.length
    && new Set(evidence.managers.map(row => row.space)).size === active.length
    && active.every(manager => evidence.managers.some(row => row.space === manager.space && row.fenced === true && row.seats === 0));
}

/** Resume only a completed publication that named a pending launch. Failure leaves it deferred. */
export async function activateDeferredLaunch(entry: string, version: string): Promise<void> {
  const pending = () => !readUpdateRecovery() && !installationWriter() && deferredUpdateActivation(entry, version) === pendingLaunchDeferral;
  const globalRoot = dirname(dirname(dirname(entry)));
  if (basename(globalRoot) !== "node_modules" || !pending() || installedGenerationVersion() !== version) return;
  const paths = daemonPaths();
  const lifetime = await observeUpdateDaemon(paths);
  if (!lifetime) return; // A stopped service loads the installed version when it starts.
  const current = await queryDaemon({ paths, timeoutMs: 3_000 });
  if (!current.ok || current.result.pid !== lifetime.pid || current.result.version === version || !Array.isArray(current.result.managers)) return;
  const identity = installedDaemonIdentity(paths);
  if (!identity.same) return;
  const idle = await Promise.all(current.result.managers.map(async manager => manager.pid === undefined ? manager.state !== "starting"
    : !!manager.instanceId && manager.state === "answering" && await hostedLaunchesIdle(manager.space, manager.instanceId)));
  if (!idle.every(Boolean)) return;
  const release = claimIdleGlobalUpdateRoot(globalRoot);
  if (!release) return;
  try {
    if (!pending() || installedGenerationVersion() !== version) return;
    const peer = { paths, expectedLifetime: lifetime, timeoutMs: 20_000 };
    try {
      const fenced = await managerViaDaemon(peer, { op: "managers-prepare-restart" });
      if (!("pid" in fenced && "version" in fenced) || fenced.pid !== lifetime.pid || fenced.version !== current.result.version) return;
      // Prepare closes admission, waits for previously admitted launches and refuses a nonempty
      // inventory. Check the child-scoped evidence rather than asking the closed public route.
      const prepared = await queryDaemon({ paths, timeoutMs: 12_000 });
      if (!prepared.ok || !emptyPreparedRestart(prepared.result, fenced) || !pending()) return;
      await restartInstalled(paths, undefined, false, version, undefined, undefined, { ...lifetime, receiptKey: identity.receiptKey });
      await answeringAt(paths, version, 20_000);
    } finally {
      await managerViaDaemon({ ...peer, timeoutMs: 3_000 }, { op: "managers-abort-restart" }).catch(() => {});
    }
  } finally { release(); }
}
