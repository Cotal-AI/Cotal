import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { writeSecretFileAtomic } from "@cotal-ai/core";
import { spaceSegment } from "@cotal-ai/workspace";
import type { DaemonPaths } from "./endpoint.js";
import { managerCleanupFile, readManagerCleanup } from "./manager-cleanup.js";
import type { Live } from "./manager.js";
import { assertManagerUserService, findManagerUnit, ManagerUnit } from "./manager-unit.js";

export const withdrawalFile = (intent: string) => `${intent}.withdrawn`;
export const daemonManagerIntentFile = (space: string, home: string) => join(home, "daemon", spaceSegment(space), "manager-host.json");

export function clearCompletedLocalWithdrawal(home: string, space: string): void {
  const intent = daemonManagerIntentFile(space, home);
  if (withdrawalOptions(intent, space)?.local && !existsSync(intent) && !existsSync(managerCleanupFile(home, space))) rmSync(withdrawalFile(intent), { force: true });
}

export function recordManagerWithdrawal(intent: string, space: string, local: boolean): void {
  const saved = withdrawalOptions(intent, space);
  if (!saved || (local && !saved.local)) writeSecretFileAtomic(withdrawalFile(intent), JSON.stringify({ v: 1, space, local }));
}

export function withdrawalOptions(intent: string, space: string): { local?: boolean } | undefined {
  const file = withdrawalFile(intent);
  if (!existsSync(file)) return;
  const saved = JSON.parse(readFileSync(file, "utf8")) as { v?: unknown; space?: unknown; local?: unknown };
  if (saved?.v !== 1 || saved.space !== space || (saved.local !== undefined && typeof saved.local !== "boolean")) throw new Error("Invalid hosted Manager withdrawal record");
  return { local: saved.local === true };
}

type Adoption = {
  home: string;
  version: string;
  paths: DaemonPaths;
  live: Map<string, Live>;
  intent: (space: string) => string;
  exited: (l: Live) => void;
  ready: (l: Live, instanceId: string) => Promise<void>;
};

export async function attachHostedManagerUnit(deps: Adoption, space: string, existing?: Live): Promise<boolean> {
  const { home, version, paths, live, intent, exited, ready } = deps;
  const unit = await findManagerUnit(home, space, paths);
  if (!unit) return false;
  if (existsSync(withdrawalFile(intent(space)))) {
    try { await unit.stopUnit(); } finally { unit.release(); }
    return false;
  }
  let instanceId: string;
  try {
    await unit.verifyNative();
    instanceId = await unit.readyInstance();
    const cleanup = readManagerCleanup(home, space);
    if (!existsSync(intent(space)) || existsSync(withdrawalFile(intent(space))) || cleanup?.phase !== "hosted" || cleanup.instanceId !== instanceId || !unit.connected)
      throw new Error("The retained hosted Manager has no matching hosting intent and cleanup record");
  } catch (error) { unit.release(); throw error; }
  if (live.get(space)?.child) { unit.release(); return true; }
  const l: Live = existing ?? { view: { space, state: "starting", restarts: 0 }, stopping: false, failures: 0 };
  l.child = unit;
  l.view = { ...l.view, state: "starting", pid: unit.pid, managerVersion: unit.version, retained: unit.version !== version };
  live.set(space, l);
  l.exited = new Promise(resolve => unit.once("exit", () => { resolve(); if (l.child === unit) exited(l); }));
  l.view = { ...l.view, instanceId };
  await ready(l, instanceId);
  return true;
}

export async function attachHostedManagerUnits(spaces: string[], attach: (space: string) => Promise<boolean>, blocked: Map<string, string>): Promise<void> {
  await Promise.all(spaces.map(async space => {
    try { await attach(space); }
    catch (error) { blocked.set(space, error instanceof Error ? error.message : String(error)); }
  }));
}

export async function verifyHostedHandoff(live: Map<string, Live>, blocked: Map<string, string>): Promise<boolean> {
  await assertManagerUserService();
  await Promise.all([...live.values()].flatMap(l => [l.starting, l.stopTask, l.healthTask]));
  if (blocked.size) throw new Error("a retained Manager could not be verified; the service will retry without stopping it");
  const children = [...live.values()].flatMap(l => l.child ? [l.child] : []);
  if (!children.every(child => child instanceof ManagerUnit)) return false;
  await Promise.all(children.map(async child => { await child.verifyNative(); await child.observations(); }));
  return true;
}
