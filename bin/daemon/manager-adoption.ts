import { existsSync } from "node:fs";
import { writeSecretFileAtomic } from "@cotal-ai/core";
import type { DaemonPaths } from "./endpoint.js";
import { readManagerCleanup } from "./manager-cleanup.js";
import type { Live } from "./manager.js";
import { findManagerUnit, ManagerUnit } from "./manager-unit.js";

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
  const l: Live = existing ?? { view: { space, state: "starting", restarts: 0 }, stopping: false, failures: 0 };
  l.child = unit;
  l.view = { ...l.view, state: "starting", pid: unit.pid, managerVersion: unit.version, retained: unit.version !== version };
  live.set(space, l);
  l.exited = new Promise(resolve => unit.once("exit", () => { resolve(); exited(l); }));
  const instanceId = await unit.readyInstance();
  const cleanup = readManagerCleanup(home, space);
  if (cleanup?.phase !== "hosted" || cleanup.instanceId !== instanceId) throw new Error("The retained hosted Manager has no matching cleanup record");
  l.view = { ...l.view, instanceId };
  const file = intent(space);
  if (!existsSync(file)) writeSecretFileAtomic(file, JSON.stringify({ v: 1, space }));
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
  await Promise.all([...live.values()].flatMap(l => [l.starting, l.stopTask, l.healthTask]));
  if (blocked.size) throw new Error("a retained Manager could not be verified; the service will retry without stopping it");
  const children = [...live.values()].flatMap(l => l.child ? [l.child] : []);
  if (!children.every(child => child instanceof ManagerUnit)) return false;
  await Promise.all(children.map(child => child.observations()));
  return true;
}
