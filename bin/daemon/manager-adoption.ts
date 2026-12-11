import { existsSync, rmSync } from "node:fs";
import type { DaemonPaths } from "./endpoint.js";
import type { ManagerHost } from "./manager-host.js";
import { readManagerCleanup } from "./manager-cleanup.js";
import type { Live } from "./manager.js";
import { assertManagerUserService, findManagerUnit, ManagerUnit, type ManagerControl } from "./manager-unit.js";
import { managerExitReason } from "./manager-unit-log.js";
import type { HostedManager } from "./protocol.js";

type Adoption = {
  home: string;
  version: string;
  paths: DaemonPaths;
  control?: ManagerControl;
  live: Map<string, Live>;
  intent: (space: string) => string;
  exited: (l: Live) => void;
  ready: (l: Live, instanceId: string) => Promise<void>;
  /** The native host that finds and verifies the unit. Only an in-process caller sets it; the service passes none. */
  host?: ManagerHost;
};

export async function attachHostedManagerUnit(deps: Adoption, space: string, existing?: Live): Promise<boolean> {
  const { home, version, paths, live, intent, exited, ready } = deps;
  const unit = await findManagerUnit(home, space, paths, true, deps.host, deps.control);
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
  l.view = { ...withoutObservation(l.view), state: "starting", pid: unit.pid, managerVersion: unit.version, retained: unit.version !== version };
  live.set(space, l);
  l.exited = new Promise(resolve => unit.once("exit", (code: number | null, signal: NodeJS.Signals | null, stderr: string) => {
    resolve();
    if (l.child !== unit) return;
    const reason = managerExitReason(code, signal);
    const lastExit = l.stopping && code === 0 ? undefined : code !== 0 && stderr ? `${reason}: ${stderr}` : reason;
    l.view = { ...withoutObservation(l.view), pid: undefined, connection: undefined, reason, lastExit };
    exited(l);
  }));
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

/** A status probe's answer. A failed probe says why, by class: only `unavailable` means no response came. */
export type ProbeReply =
  | { ok: true; data?: unknown; instanceId?: string }
  | { ok: false; class: "unavailable" | "denied" | "mismatch" | "unclassified"; error: string };

/** How a Manager adopted by local proof alone is reported while its mesh status gets no answer. */
export const LOCAL_ONLY_SENTENCE = (instanceId: string): string => `Manager ${instanceId} is running locally. Its mesh status could not be verified.`;

export const connectors = (data: unknown): HostedManager["connectors"] => (data as { connectors?: HostedManager["connectors"] } | undefined)?.connectors;

/** The unit's native check and a local hello, both for this observation. */
async function provenLocally(unit: ManagerUnit): Promise<boolean> {
  try { await unit.verifyNative(); await unit.observations(); return true; }
  catch { return false; }
}

/** A view with no recorded observation: what holds when its Manager process changes. */
export function withoutObservation({ unitBirth: _b, localProof: _l, probeClass: _p, ...view }: HostedManager): HostedManager {
  return view;
}

/** What one status observation of a hosted Manager records for the update's retain-hosted wait: the unit's
 *  birth, a local proof taken for this observation, and the probe's class. A plain child records nothing. */
export async function observationFields(child: unknown, reply: ProbeReply): Promise<Pick<HostedManager, "unitBirth" | "localProof" | "probeClass">> {
  if (!(child instanceof ManagerUnit)) return {};
  return { unitBirth: child.birth, localProof: await provenLocally(child), probeClass: reply.ok ? "answering" : reply.class };
}

export async function observeAdoptedManager(l: Live, instanceId: string, probe: (l: Live, instanceId: string) => Promise<ProbeReply>, closed: () => boolean, refusalFile: (space: string) => string, observe: (l: Live) => void): Promise<void> {
  const selected = l.child;
  const reply = await probe(l, instanceId);
  const fields = await observationFields(selected, reply);
  // An answer counts only for the instance this occurrence was adopted as.
  if (l.child !== selected || l.stopping || closed() || l.view.instanceId !== instanceId) return;
  l.view = { ...l.view, ...fields };
  const local = fields.localProof === true;
  if (reply.ok) {
    rmSync(refusalFile(l.view.space), { force: true });
    l.startupFailure = undefined; l.exits = undefined;
    l.view = { ...l.view, state: "answering", connectors: connectors(reply.data), reason: undefined, lastRefusal: undefined, next: undefined, observedAt: new Date().toISOString() };
  } else if (!reply.ok && reply.class === "unavailable") {
    // Adopted by local proof alone: no answering state and no seat inventory. Its last answer stays as observedAt.
    l.view = { ...l.view, state: "starting", reason: local ? LOCAL_ONLY_SENTENCE(instanceId) : reply.error, next: undefined };
  }
  observe(l);
}
