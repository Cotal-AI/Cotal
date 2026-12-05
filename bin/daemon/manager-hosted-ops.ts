import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { DaemonPaths } from "./endpoint.js";
import { HOSTED_AGENT_INVENTORY_BYTES, readHostedAgents, readHostedConnectors } from "./agents.js";
import { verifyHostedHandoff } from "./manager-adoption.js";
import type { hostedManagerChildren } from "./manager-children.js";
import type { Live } from "./manager.js";
import { ManagerUnit, type ManagerChild } from "./manager-unit.js";
import { daemonManagerIntentFile } from "./manager-withdrawal.js";
import type { ManagerStartFailureCode } from "./manager-start-failure.js";
import type { HostedAgents, HostedManager } from "./protocol.js";

export async function retainedManagerSpaces(login: { owner: string } | undefined, attachingUnits: Promise<void> | undefined, blockedUnits: ReadonlyMap<string, string>, live: ReadonlyMap<string, Live>): Promise<string[]> {
  await attachingUnits;
  if (blockedUnits.size) throw new Error("Cannot verify the retained Managers' sign-ins");
  const spaces: string[] = [];
  for (const [space, row] of live) {
    if (!(row.child instanceof ManagerUnit)) continue;
    const target = await row.child.withdrawalTarget();
    if (!target || !login) throw new Error("Cannot verify the retained Managers' sign-ins");
    if (target.binding.owner === login.owner) spaces.push(space);
  }
  return spaces;
}

export async function prepareHostedHandoff(independentUnits: DaemonPaths | undefined, generationPending: () => boolean, begin: () => void, abort: () => void, live: Parameters<typeof verifyHostedHandoff>[0], blockedUnits: Parameters<typeof verifyHostedHandoff>[1]): Promise<boolean> {
  if (!independentUnits || (await import("./runtime-layout.js")).linkedLinuxRuntime()) return false;
  if (generationPending()) throw new Error("another generation transition is in progress");
  begin();
  try {
    if (await verifyHostedHandoff(live, blockedUnits)) return true;
  } catch (error) { abort(); throw error; }
  abort(); return false;
}

export async function retryHostedManagerAdoption(space: string, initial: boolean, home: string, blockedUnits: Map<string, string>, attachUnit: (space: string) => Promise<boolean>, startupFailure: (space: string) => ManagerStartFailureCode | undefined, start: (space: string) => Promise<HostedManager>): Promise<boolean> {
  const attached = await attachUnit(space);
  blockedUnits.delete(space);
  if (!attached && !initial && startupFailure(space) !== "connector-generation-mismatch" && existsSync(daemonManagerIntentFile(space, home)))
    setImmediate(() => void start(space).catch(() => {}));
  return attached;
}

export async function refreshHostedConnectors(live: ReadonlyMap<string, Live>, stale: () => boolean, notify: () => void): Promise<void> {
  if (stale()) return;
  const changed = await Promise.all([...live.values()].map(l => {
    const child = l.child, instance = l.view.instanceId;
    if (!child || l.stopping || l.starting || l.view.state !== "answering") return false;
    return l.refreshingConnectors ??= readHostedConnectors(child).then(connectors => {
      if (l.child !== child || l.view.instanceId !== instance || l.stopping || l.view.state !== "answering" || stale()) return false;
      const old = l.view.connectors?.map(({ agent, state, reason }) => ({ agent, state, ...(reason === undefined ? {} : { reason }) }));
      if (JSON.stringify(old) === JSON.stringify(connectors)) return false;
      l.view = { ...l.view, connectors };
      return true;
    }, () => false).finally(() => { l.refreshingConnectors = undefined; });
  }));
  if (changed.some(Boolean)) notify();
}

export async function hostedAgentInventory(cachedOnly: boolean, attachingUnits: Promise<void> | undefined, live: ReadonlyMap<string, Live>, blockedUnits: ReadonlyMap<string, string>): Promise<HostedAgents[]> {
  if (attachingUnits) await attachingUnits;
  const observations = await Promise.all([...live.values()].filter(l => l.view.state !== "stopped").map(async l => {
    if (cachedOnly && l.agents && l.child && !l.stopping) return l.agents;
    const child = l.child;
    const space = l.view.space;
    try {
      // The launch already reads inventory after readiness. A booting child does not
      // answer this IPC, so status must not wait for its inventory timeout.
      if (!child || (l.starting && l.view.state !== "answering")) throw new Error("Manager unavailable");
      const agents = await readHostedAgents(child);
      if (l.child !== child || l.stopping) throw new Error("Manager changed");
      const row: HostedAgents = { space, observedAt: new Date().toISOString(), state: "read" as const, agents };
      l.agents = row;
      return row;
    } catch {
      const row: HostedAgents = { space, observedAt: new Date().toISOString(), state: "unreadable" as const, message: "Could not read agents for this space." };
      l.agents = row;
      return row;
    }
  }));
  for (const space of blockedUnits.keys()) if (!observations.some(row => row.space === space)) observations.push({ space, observedAt: new Date().toISOString(), state: "unreadable", message: "Could not verify the retained Manager for this space." });
  let bytes = 0;
  return observations.map(row => {
    bytes += Buffer.byteLength(JSON.stringify(row));
    return bytes <= HOSTED_AGENT_INVENTORY_BYTES ? row : { space: row.space, observedAt: row.observedAt, state: "unreadable" as const, message: "Could not read agents within the local response limit." };
  });
}

export async function preparedEvidence(generationPrepared: () => boolean, live: ReadonlyMap<string, Live>, generationCall: ReturnType<typeof hostedManagerChildren>["generationCall"], generationAttempts: ReadonlyMap<ManagerChild, string>): Promise<{ prepared: boolean; managers: { space: string; seats: number; fenced: boolean }[] }> {
  // Only a prepared restart has evidence to give. An ordinary status asks no Manager anything.
  if (!generationPrepared()) return { prepared: false, managers: [] };
  const rows = await Promise.all([...live.values()].filter(l => l.child).map(async l => {
    const child = l.child!;
    const work = await generationCall(child, randomUUID(), "inspect");
    if (work === undefined || l.child !== child) throw new Error(`hosted Manager for ${l.view.space} changed during prepared observation`);
    return { space: l.view.space, seats: work.seats, fenced: generationPrepared() && generationAttempts.has(child) && !work.workflowsActive };
  }));
  return { prepared: generationPrepared(), managers: rows };
}
