import { lstatSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { homeCotalDir, spaceFromSegment } from "@cotal-ai/workspace";
import { readHostedAgents } from "./agents.js";
import type { DaemonPaths } from "./endpoint.js";
import { findManagerUnit, recordedManagerInvocation } from "./manager-unit.js";
import type { HostedAgents } from "./protocol.js";
import { daemonManagerIntentFile, matchesManagerInvocation, readManagerWithdrawal, withdrawalFile, writeManagerWithdrawal, type ManagerInvocation } from "./manager-withdrawal.js";
import { managerCleanupFile } from "./manager-cleanup.js";
import { removeServiceRecords } from "./service-records.js";
import { supportsIndependentManagers } from "./manager-host-platform.js";

async function withUnits<T>(paths: DaemonPaths, daemonHome: string | undefined, use: (space: string, unit: NonNullable<Awaited<ReturnType<typeof findManagerUnit>>>) => Promise<T>, reap = false, spaces?: ReadonlySet<string>): Promise<T[]> {
  if (!supportsIndependentManagers) return [];
  const home = daemonHome ?? homeCotalDir();
  const dir = join(home, "daemon");
  if (!lstatSync(dir, { throwIfNoEntry: false })) return [];
  const rows = await Promise.all(readdirSync(dir, { withFileTypes: true }).map(async entry => {
    const space = entry.isDirectory() ? spaceFromSegment(entry.name) : undefined;
    if (!space || (spaces && !spaces.has(space))) return [];
    const unit = await findManagerUnit(home, space, paths, reap);
    if (!unit) return [];
    try { await unit.verifyNative(); return [await use(space, unit)]; }
    finally { unit.release(); }
  }));
  return rows.flat();
}

export function offlineHostedAgents(paths: DaemonPaths, home?: string): Promise<HostedAgents[]> {
  return withUnits(paths, home, async (space, unit) => ({ space, state: "read", observedAt: new Date().toISOString(), agents: await readHostedAgents(unit) }));
}

export function offlineManagerPids(paths: DaemonPaths, home: string): Promise<number[]> {
  return withUnits(paths, home, async (_space, unit) => unit.pid);
}

export function offlineManagerOccurrences(paths: DaemonPaths, home: string, spaces?: ReadonlySet<string>) {
  return withUnits(paths, home, async (space, unit) => ({ space, ...unit.occurrence }), false, spaces);
}

export function offlineManagerInventory(paths: DaemonPaths, home: string, allowUnknownAgents = false) {
  return withUnits(paths, home, async (space, unit) => {
    const target = await unit.withdrawalTarget();
    const observedAt = new Date().toISOString();
    const agents = await readHostedAgents(unit).then(
      (agents): HostedAgents => ({ space, state: "read", observedAt, agents }),
      (error): HostedAgents => {
        if (!allowUnknownAgents) throw error;
        return { space, state: "unreadable", observedAt, message: "Could not read agents for this space." };
      },
    );
    return { space, target, agents };
  });
}

export async function stopIndependentManagers(paths: DaemonPaths, home?: string): Promise<void> {
  await withUnits(paths, home, async (_space, unit) => unit.stopUnit(), process.platform !== "linux");
}

/** Stop every retained Manager because a person stopped the service. One that does not stop within `graceMs` has its process ended.
 *  Returns the spaces whose Manager is not confirmed gone, so one that cannot be read never keeps the others running. */
export async function endIndependentManagers(paths: DaemonPaths, daemonHome: string | undefined, graceMs: number): Promise<string[]> {
  if (!supportsIndependentManagers) return [];
  const home = daemonHome ?? homeCotalDir();
  const dir = join(home, "daemon");
  if (!lstatSync(dir, { throwIfNoEntry: false })) return [];
  const left = await Promise.all(readdirSync(dir, { withFileTypes: true }).map(async entry => {
    const space = entry.isDirectory() ? spaceFromSegment(entry.name) : undefined;
    if (!space) return [];
    let unit: Awaited<ReturnType<typeof findManagerUnit>>;
    try { unit = await findManagerUnit(home, space, paths, process.platform !== "linux"); }
    catch { return [space]; }
    if (!unit) return [];
    const timer = new AbortController();
    try {
      const stopped = unit.stopUnit().then(() => true, () => false);
      const inTime = await Promise.race([stopped, delay(graceMs, false, { signal: timer.signal })]);
      return inTime || await unit.end() ? [] : [space];
    } finally { timer.abort(); unit.release(); }
  }));
  return left.flat();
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
