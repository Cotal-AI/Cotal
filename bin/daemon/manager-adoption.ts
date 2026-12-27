import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { DaemonPaths } from "./endpoint.js";
import { readManagerCleanup } from "./manager-cleanup.js";
import type { Live } from "./manager.js";
import { assertManagerUserService, findManagerUnit, ManagerUnit, type ManagerChild, type ManagerControl } from "./manager-unit.js";
import { managerExitReason } from "./manager-unit-log.js";
import { offlineManagerPids } from "./manager-unit-offline.js";
import { readSourceEdit } from "./install-source-edit.js";
import { processBirth } from "./lifetime.js";
import type { GenerationRetries } from "./generation-retry.js";
import type { HostedManagerChildren } from "./manager-children.js";

export const SEAT_HOLD_UNCONFIRMED = "This space doesn't take new agents yet.";

type Adoption = {
  home: string;
  version: string;
  paths: DaemonPaths;
  control?: ManagerControl;
  live: Map<string, Live>;
  intent: (space: string) => string;
  exited: (l: Live, unit: ManagerUnit) => void;
  ready: (l: Live, instanceId: string) => Promise<void>;
  abortMoveHold: (l: Live, unit: ManagerUnit) => Promise<void>;
};

export async function attachHostedManagerUnit(deps: Adoption, space: string, existing?: Live): Promise<boolean> {
  const { home, version, paths, live, intent, exited, ready } = deps;
  const unit = await findManagerUnit(home, space, paths, true, undefined, deps.control);
  if (!unit) return false;
  let instanceId: string;
  try {
    await unit.verifyNative();
    instanceId = await unit.readyInstance();
    const cleanup = readManagerCleanup(home, space);
    if (!existsSync(intent(space)) || cleanup?.phase !== "hosted" || cleanup.instanceId !== instanceId || !unit.connected)
      throw new Error("The retained hosted Manager has no matching hosting intent and cleanup record");
  } catch (error) { unit.release(); throw error; }
  if (live.get(space)?.child) { unit.release(); return true; }
  const l: Live = existing ?? { view: { space, state: "starting", restarts: 0 }, stopping: false, failures: 0 };
  l.child = unit;
  l.view = { ...l.view, state: "starting", pid: unit.pid, managerVersion: unit.version, retained: unit.version !== version };
  live.set(space, l);
  l.exited = new Promise(resolve => unit.once("exit", (code: number | null, signal: NodeJS.Signals | null, stderr: string) => {
    resolve();
    if (l.child === unit) {
      const reason = managerExitReason(code, signal);
      const lastExit = l.stopping && code === 0 ? undefined : code !== 0 && stderr ? `${reason}: ${stderr}` : reason;
      l.view = { ...l.view, pid: undefined, connection: undefined, reason, lastExit };
    }
    exited(l, unit);
  }));
  l.view = { ...l.view, instanceId };
  await releaseAdoptedMoveHold(paths, space, l, instanceId, deps.abortMoveHold);
  await ready(l, instanceId);
  return true;
}

export async function attachHostedManagerUnits(spaces: string[], attach: (space: string) => Promise<boolean>, blocked: Map<string, string>): Promise<void> {
  await Promise.all(spaces.map(async space => {
    try { await attach(space); }
    catch (error) { blocked.set(space, error instanceof Error ? error.message : String(error)); }
  }));
}

/** `ahead` is what runs for a first Manager before there is one. It writes the same files, so the next service waits for it as well. */
export async function verifyHostedHandoff(live: Map<string, Live>, blocked: Map<string, string>, ahead: () => Promise<void> | undefined, linux?: { paths: DaemonPaths; home: string }): Promise<boolean> {
  await ahead();
  await assertManagerUserService();
  await Promise.all([...live.values()].flatMap(l => [l.starting, l.stopTask, l.healthTask]));
  if (blocked.size) throw new Error("a retained Manager could not be verified; the service will retry without stopping it");
  const children = [...live.values()].flatMap(l => l.child ? [l.child] : []);
  if (!children.every(child => child instanceof ManagerUnit)) return false;
  await Promise.all(children.map(async child => {
    await child.verifyNative();
    const observations = await child.observations();
    if (linux && !observations.some(frame => frame.kind === "manager-supervisor" && frame.state === "pinned"))
      throw new Error("a hosted Manager has no verified supervisor binding");
  }));
  if (linux) {
    const recorded = await offlineManagerPids(linux.paths, linux.home);
    if (recorded.length !== children.length || recorded.some(pid => !children.some(child => child.pid === pid)))
      throw new Error("the independent Manager units do not match the hosted Managers");
  }
  return true;
}

/** A guarded, acknowledged abort runs after the Manager's supervisor-change handler. */
async function releaseAdoptedMoveHold(paths: DaemonPaths, space: string, l: Live, instance: string, abort: Adoption["abortMoveHold"]): Promise<void> {
  if (!(l.child instanceof ManagerUnit)) return;
  const child = l.child;
  const { unit, pid, birth } = child.occurrence;
  let move;
  try { move = readSourceEdit(paths.state)?.retainedMove; }
  catch { return; }
  if (!move || processBirth(move.oldPid) === move.oldBirth || !move.managers.some(row => row.space === space && row.unit === unit && row.pid === pid && row.birth === birth && row.instance === instance)) return;
  await abort(l, child);
}

export async function abortMoveHold(l: Live, child: ManagerUnit, attempts: Map<ManagerChild, string>, retries: GenerationRetries, call: HostedManagerChildren["generationCall"], notify: () => void): Promise<void> {
  if (l.child !== child || !child.connected) return;
  const attempt = randomUUID();
  attempts.set(child, attempt);
  retries.local(attempt);
  l.seatHoldUnconfirmed = true;
  const ended = () => { if (!l.child || l.child === child) { delete l.seatHoldUnconfirmed; notify(); } };
  const abort = async () => {
    if (!child.connected) throw new Error("the agent host disconnected before confirming seat admission");
    await call(child, attempt, "abort");
    if (!child.connected) throw new Error("the agent host disconnected before confirming seat admission");
  };
  try { await abort(); retries.settle(child, attempt); ended(); }
  catch (error) {
    if (l.child !== child || !child.connected) { retries.settle(child, attempt, false); ended(); return; }
    if (attempts.get(child) !== attempt) return;
    retries.keep(child, attempt, error, { abort, ended });
  }
}

export function settleAdoptedExit(child: ManagerUnit, attempts: Map<ManagerChild, string>, retries: GenerationRetries): boolean {
  const attempt = attempts.get(child);
  if (attempt === undefined) return false;
  retries.settle(child, attempt, false);
  return true;
}
