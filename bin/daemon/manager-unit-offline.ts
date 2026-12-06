import { lstatSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { CommandFailure, homeCotalDir, spaceFromSegment } from "@cotal-ai/workspace";
import { readHostedAgents } from "./agents.js";
import type { DaemonPaths } from "./endpoint.js";
import { findManagerUnit, recordedManagerInvocation } from "./manager-unit.js";
import type { HostedAgents } from "./protocol.js";
import { daemonManagerIntentFile, matchesManagerInvocation, readManagerWithdrawal, withdrawalFile, writeManagerWithdrawal, type ManagerInvocation } from "./manager-withdrawal.js";
import { managerCleanupFile } from "./manager-cleanup.js";
import { removeServiceRecords } from "./service-records.js";
import { supportsIndependentManagers } from "./manager-host-platform.js";

async function withUnits<T>(paths: DaemonPaths, daemonHome: string | undefined, use: (space: string, unit: NonNullable<Awaited<ReturnType<typeof findManagerUnit>>>, invocation: string) => Promise<T>, reap = false): Promise<T[]> {
  if (!supportsIndependentManagers) return [];
  const home = daemonHome ?? homeCotalDir();
  const dir = join(home, "daemon");
  if (!lstatSync(dir, { throwIfNoEntry: false })) return [];
  const rows = await Promise.all(readdirSync(dir, { withFileTypes: true }).map(async entry => {
    const space = entry.isDirectory() ? spaceFromSegment(entry.name) : undefined;
    if (!space) return [];
    const unit = await findManagerUnit(home, space, paths, reap);
    if (!unit) return [];
    try { return [await use(space, unit, await unit.verifyNative())]; }
    finally { unit.release(); }
  }));
  return rows.flat();
}

export function offlineHostedAgents(paths: DaemonPaths, home?: string): Promise<HostedAgents[]> {
  return withUnits(paths, home, async (space, unit) => ({ space, state: "read", observedAt: new Date().toISOString(), agents: await readHostedAgents(unit) }));
}

/** Read the same independently supervised units that an offline takeover stops. */
export async function offlineTakeoverInventory(paths: DaemonPaths, home?: string) {
  try {
    const hosts = await withUnits(paths, home, async (space, unit, invocation) => {
      const observedAt = new Date().toISOString();
      const row: HostedAgents = await readHostedAgents(unit).then(
        agents => ({ space, state: "read", observedAt, agents }),
        (error: Error) => ({ space, state: "unreadable", observedAt, message: error.message }));
      return { row, invocation, stop: () => unit.stopUnit(invocation) };
    });
    return hosts.sort((a, b) => a.row.space.localeCompare(b.row.space));
  } catch { return null; }
}

export function offlineTakeoverKey(rows: readonly HostedAgents[] | null, invocations?: readonly string[]): string {
  return JSON.stringify([invocations, rows?.map(row => [row.space, row.state, row.state === "read" ? row.agents
    .filter(agent => agent.state === "running")
    .map(agent => JSON.stringify([agent.name, agent.application, agent.lifecycleUid, agent.startedAt])).sort() : null])]);
}

function takeoverPlanChanged(): CommandFailure {
  return new CommandFailure("refused", "CONFLICT", "this computer changed since Repair checked it; nothing was changed", { native: { code: "PLAN_CHANGED" } });
}

export async function stopApprovedOfflineManagers(paths: DaemonPaths, home: string | undefined, expected: string | undefined, answering: boolean): Promise<void> {
  if (answering) { if (expected !== undefined) throw takeoverPlanChanged(); return; }
  if (expected === undefined) throw takeoverPlanChanged();
  const hosts = await offlineTakeoverInventory(paths, home);
  if (!hosts || offlineTakeoverKey(hosts.map(host => host.row), hosts.map(host => host.invocation)) !== expected)
    throw takeoverPlanChanged();
  // Lifetime exclusion prevents a new daemon, but cannot fence launches inside these Managers.
  await Promise.all(hosts.map(host => host.stop()));
}

export function offlineManagerInventory(paths: DaemonPaths, home: string) {
  return withUnits(paths, home, async (space, unit) => {
    const target = await unit.withdrawalTarget();
    const agents: HostedAgents = { space, state: "read", observedAt: new Date().toISOString(), agents: await readHostedAgents(unit) };
    return { space, target, agents };
  });
}

export async function stopIndependentManagers(paths: DaemonPaths, home?: string): Promise<void> {
  await withUnits(paths, home, async (_space, unit) => unit.stopUnit(), process.platform !== "linux");
}

export async function stopIndependentManager(paths: DaemonPaths, home: string, space: string, local: boolean, expected: ManagerInvocation): Promise<void> {
  const unit = await findManagerUnit(home, space, paths, false);
  if (!unit) throw new Error("The retained Manager changed before withdrawal could be recorded");
  try {
    const target = await unit.withdrawalTarget();
    if (!target || !matchesManagerInvocation(expected, target)) throw new Error("Cannot verify the retained Manager's sign-in");
    const saved = readManagerWithdrawal(home, space);
    writeManagerWithdrawal(home, space, target, local || !!(saved?.local && matchesManagerInvocation(saved, target)));
    await unit.stopUnit(target.invocation);
  } finally { unit.release(); }
}

export async function resumeIndependentWithdrawals(paths: DaemonPaths, home: string, log: (line: string) => void): Promise<string[]> {
  const dir = join(home, "daemon");
  const remote: string[] = [];
  if (!lstatSync(dir, { throwIfNoEntry: false })) return remote;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const space = entry.isDirectory() ? spaceFromSegment(entry.name) : undefined;
    if (!space) continue;
    const row = readManagerWithdrawal(home, space);
    if (!row || row.completed) continue;
    const recorded = recordedManagerInvocation(home, space, paths);
    if (!recorded || !matchesManagerInvocation(row, recorded)) { log(`daemon: ignored a stale Manager withdrawal for ${space}`); continue; }
    const unit = await findManagerUnit(home, space, paths, false);
    if (unit) {
      try {
        const target = await unit.withdrawalTarget();
        if (!target || !matchesManagerInvocation(row, target)) { log(`daemon: ignored a stale Manager withdrawal for ${space}`); continue; }
        await unit.stopUnit(row.invocation);
      } finally { unit.release(); }
    }
    rmSync(daemonManagerIntentFile(space, home), { force: true });
    if (row.local) {
      rmSync(managerCleanupFile(home, space), { force: true });
      removeServiceRecords(home, space);
      writeManagerWithdrawal(home, space, row, true, true);
    } else remote.push(space);
  }
  return remote;
}

export function finishIndependentWithdrawal(home: string, space: string): void {
  const row = readManagerWithdrawal(home, space);
  if (row?.local) writeManagerWithdrawal(home, space, row, true, true);
  else if (row) rmSync(withdrawalFile(daemonManagerIntentFile(space, home)), { force: true });
}
