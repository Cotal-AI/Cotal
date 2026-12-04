import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { homeCotalDir, spaceFromSegment } from "@cotal-ai/workspace";
import { readHostedAgents } from "./agents.js";
import type { DaemonPaths } from "./endpoint.js";
import { findManagerUnit } from "./manager-unit.js";
import type { HostedAgents } from "./protocol.js";

async function withUnits<T>(paths: DaemonPaths, daemonHome: string | undefined, use: (space: string, unit: NonNullable<Awaited<ReturnType<typeof findManagerUnit>>>) => Promise<T>): Promise<T[]> {
  if (process.platform !== "linux") return [];
  const home = daemonHome ?? homeCotalDir();
  const dir = join(home, "daemon");
  if (!lstatSync(dir, { throwIfNoEntry: false })) return [];
  const rows = await Promise.all(readdirSync(dir, { withFileTypes: true }).map(async entry => {
    const space = entry.isDirectory() ? spaceFromSegment(entry.name) : undefined;
    if (!space) return [];
    const unit = await findManagerUnit(home, space, paths, false);
    if (!unit) return [];
    try { await unit.verifyNative(); return [await use(space, unit)]; }
    finally { unit.release(); }
  }));
  return rows.flat();
}

export function offlineHostedAgents(paths: DaemonPaths, home?: string): Promise<HostedAgents[]> {
  return withUnits(paths, home, async (space, unit) => ({ space, state: "read", observedAt: new Date().toISOString(), agents: await readHostedAgents(unit) }));
}

export async function stopIndependentManagers(paths: DaemonPaths, home?: string): Promise<void> {
  await withUnits(paths, home, async (_space, unit) => unit.stopUnit());
}

export async function stopIndependentManager(paths: DaemonPaths, home: string, space: string): Promise<void> {
  if (process.platform !== "linux") return;
  const unit = await findManagerUnit(home, space, paths, false);
  if (!unit) return;
  try { await unit.stopUnit(); } finally { unit.release(); }
}
