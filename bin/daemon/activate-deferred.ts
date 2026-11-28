import { basename, dirname } from "node:path";
import { claimIdleGlobalUpdateRoot, deferredUpdateActivation, installationWriter, readUpdateRecovery } from "@cotal-ai/workspace";
import { managerViaDaemon, queryDaemon } from "./client.js";
import { daemonPaths } from "./endpoint.js";
import { installedGenerationVersion } from "./generation.js";
import { answeringAt, installedDaemonIdentity, restartInstalled } from "./install.js";
import { observeUpdateDaemon } from "./update-lifetime.js";
import { hostedLaunchesIdle } from "./update-launch-settlement.js";
import { pendingLaunchDeferral } from "./pending-launch-deferral.js";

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
  const idle = async (status: typeof current.result) => {
    if (status.pid !== lifetime.pid || status.version !== current.result.version || !Array.isArray(status.managers)) return false;
    return (await Promise.all(status.managers.map(async manager => manager.pid === undefined ? manager.state !== "starting"
      : !!manager.instanceId && manager.state === "answering" && await hostedLaunchesIdle(manager.space, manager.instanceId)))).every(Boolean);
  };
  if (!await idle(current.result)) return;
  const release = claimIdleGlobalUpdateRoot(globalRoot);
  if (!release) return;
  try {
    if (!pending() || installedGenerationVersion() !== version) return;
    const peer = { paths, expectedLifetime: lifetime, timeoutMs: 20_000 };
    try {
      const fenced = await managerViaDaemon(peer, { op: "managers-prepare-restart" });
      // Released peers count running seats in this fence. Check reservations again while
      // admission is closed, so neither a racing launch nor an unreadable count is treated as idle.
      if (!("pid" in fenced && "version" in fenced) || !await idle(fenced) || !pending()) return;
      await restartInstalled(paths, undefined, false, version, undefined, undefined, { ...lifetime, receiptKey: identity.receiptKey });
      await answeringAt(paths, version, 20_000);
    } finally {
      await managerViaDaemon({ ...peer, timeoutMs: 3_000 }, { op: "managers-abort-restart" }).catch(() => {});
    }
  } finally { release(); }
}
