import { basename, dirname } from "node:path";
import { displayCmd } from "@cotal-ai/cli/self-exec";
import { claimIdleGlobalUpdateRoot, claimUpdateClosureAccess, deferredUpdateActivation, installationWriter, readUpdateRecovery, recordUpdateActivation } from "@cotal-ai/workspace";
import { observeExecutionVersion } from "../cotal.js";
import { cachedDaemonStatus, inspectHostedLaunches, managerViaDaemon } from "./client.js";
import { daemonPaths } from "./endpoint.js";
import { installedGenerationVersion } from "./generation.js";
import { answeringAt, installedDaemonIdentity, restartInstalled } from "./install.js";
import { processBirth } from "./lifetime.js";
import { observeUpdateDaemon } from "./update-lifetime.js";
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

async function hostedWorkIdle(paths: ReturnType<typeof daemonPaths>, status: DaemonStatus): Promise<boolean> {
  if (!Array.isArray(status.managers)) return false;
  const idle = await Promise.all(status.managers.map(async manager => {
    if (manager.pid === undefined) return manager.state !== "starting";
    if (!manager.instanceId || manager.state !== "answering") return false;
    const agents = status.agents?.find(row => row.space === manager.space);
    if (agents?.state !== "read" || agents.agents.length !== 0) return false;
    const launches = await inspectHostedLaunches(paths, manager.space, manager.instanceId, 500);
    // A released daemon only includes local agent inventory. Its prepare fence drains admitted
    // work before checking for seats. Neither snapshot alone authorizes a restart.
    return launches === undefined || launches.reserved === 0;
  }));
  return idle.every(Boolean);
}

/** Resume only a completed publication that named a pending launch. Failure leaves it deferred. */
export async function activateDeferredLaunch(entry: string, version: string): Promise<void> {
  const pending = () => !readUpdateRecovery() && !installationWriter() && deferredUpdateActivation(entry, version) === pendingLaunchDeferral;
  const installation = dirname(dirname(entry));
  const globalRoot = dirname(installation);
  if (basename(globalRoot) !== "node_modules" || !pending()) return;
  const paths = daemonPaths();
  const current = await cachedDaemonStatus({ paths });
  if (!current || current.state !== "ready" || (current.version !== version && !await hostedWorkIdle(paths, current))) return;
  const release = claimIdleGlobalUpdateRoot(globalRoot);
  if (!release) return;
  try {
    if (!pending() || installedGenerationVersion() !== version) return;
    const lifetime = await observeUpdateDaemon(paths);
    if (!lifetime || current.pid !== lifetime.pid) return;
    const identity = installedDaemonIdentity(paths);
    if (!identity.same) return;
    const clear = () => {
      if (!pending() || observeExecutionVersion(installation) !== version) throw new Error("the installed release or activation record changed");
      const done = claimUpdateClosureAccess();
      try {
        if (!pending() || observeExecutionVersion(installation) !== version) throw new Error("the installed release or activation record changed");
        recordUpdateActivation(entry, version);
      } finally { done(); }
    };
    if (current.version === version) { clear(); return; }
    const peer = { paths, expectedLifetime: lifetime, timeoutMs: 20_000 };
    const retry = `\`${displayCmd()} update\``;
    let failure: unknown;
    process.stderr.write(`Activating installed Cotal ${version}: this update was deferred for a hosted launch and the background service appears idle.\n`);
    try {
      const fenced = await managerViaDaemon(peer, { op: "managers-prepare-restart" });
      if (!("pid" in fenced && "version" in fenced) || fenced.pid !== lifetime.pid || fenced.version !== current.version)
        throw new Error("the background service changed during restart preparation");
      // Prepare closes admission, drains in-flight launches and requires an empty inventory.
      // Check the child-scoped evidence while the public route is fenced.
      const prepared = await cachedDaemonStatus({ paths, timeoutMs: 12_000 });
      if (!prepared || !emptyPreparedRestart(prepared, fenced) || !pending()) throw new Error("empty hosted restart admission could not be confirmed");
      await restartInstalled(paths, undefined, false, version, undefined, undefined, { ...lifetime, receiptKey: identity.receiptKey });
      await answeringAt(paths, version, 20_000);
      clear();
    } catch (error) {
      failure = error;
    } finally {
      if (processBirth(lifetime.pid) === lifetime.start) {
        await managerViaDaemon({ ...peer, timeoutMs: 3_000 }, { op: "managers-abort-restart" }).catch(error => { failure ??= error; });
      }
    }
    if (failure) {
      const reason = (failure instanceof Error ? failure.message : String(failure)).replace(/[\r\n]+/g, " ");
      process.stderr.write(`Could not finish activating installed Cotal ${version} (${reason}). Run ${retry} to finish activation.\n`);
    }
  } finally { release(); }
}
