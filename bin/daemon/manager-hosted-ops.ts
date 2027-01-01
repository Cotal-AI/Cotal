import { randomUUID } from "node:crypto";
import { retainManagerAuthorityRoute } from "@cotal-ai/auth";
import { mkSecretDir } from "@cotal-ai/core";
import { loadRemoteManagerInstanceId } from "@cotal-ai/manager/remote-authority";
import { writeDefaultPersonaForLaunch } from "@cotal-ai/cli/default-persona";
import { join } from "node:path";
import { isDiskFull, userAuthStateDir, workspaceSecretStore } from "@cotal-ai/workspace";
import { readManagerCleanup, STALE_MANAGER_CLEANUP, StaleManagerAuthorityRefusal, validateManagerCleanupAuthority, writeManagerCleanup } from "./manager-cleanup.js";
import { readStaleManagerCleanup, staleCleanupDeps } from "./manager-cleanup-recovery.js";
import { removeStaleManagerRegistration, repairStaleCleanup, staleCleanupFailure, StaleCleanupRefusal, type StaleCleanup, type StaleCleanupOutcome } from "./manager-stale-cleanup.js";
import { safeDiagnostic } from "./manager-unit-log.js";
import { daemonManagerRoot } from "./manager-root.js";
import { existsSync, rmSync } from "node:fs";
import type { DaemonPaths } from "./endpoint.js";
import { HOSTED_AGENT_INVENTORY_BYTES, readHostedAgents, readHostedConnectors, readHostedProcesses } from "./agents.js";
import { verifyHostedHandoff } from "./manager-adoption.js";
import { HostedWorkflowsActive, type hostedManagerChildren } from "./manager-children.js";
import type { GenerationRetries } from "./generation-retry.js";
import { ownStart } from "./manager-status.js";
import type { Live } from "./manager.js";
import { ManagerUnit, type ManagerChild } from "./manager-unit.js";
import { daemonManagerIntentFile } from "./manager-withdrawal.js";
import { ManagerStartupError, managerStartupCode, type ManagerStartFailureCode } from "./manager-start-failure.js";
import type { LocalProcesses } from "./process-report.js";
import type { HostedAgents, HostedManager } from "./protocol.js";

export class HostedManagerRefusal extends Error {
  constructor(readonly code: "SEATS_ACTIVE" | "GENERATION_PENDING" | "MANAGER_UNAVAILABLE", message: string, readonly remedy: string) { super(message); }
}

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

export async function prepareHostedHandoff(independentUnits: DaemonPaths | undefined, generationPending: () => boolean, begin: () => void, abort: () => void, live: Parameters<typeof verifyHostedHandoff>[0], blockedUnits: Parameters<typeof verifyHostedHandoff>[1], ahead: Parameters<typeof verifyHostedHandoff>[2]): Promise<boolean> {
  const layout = await import("./runtime-layout.js");
  if (!independentUnits || layout.linkedLinuxRuntime() || layout.linkedCheckout()) return false;
  if (generationPending()) throw new Error("another generation transition is in progress");
  begin();
  try {
    if (await verifyHostedHandoff(live, blockedUnits, ahead)) return true;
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

type ApplicationRefresh = {
  command: (text: string) => string;
  generationCall: ReturnType<typeof hostedManagerChildren>["generationCall"];
  generationAttempts: Map<ManagerChild, string>;
  retries: GenerationRetries;
  pending: () => boolean;
  refusal: (space: string) => Error;
  stopChild: (l: Live) => Promise<unknown>;
  launch: (l: Live) => Promise<HostedManager>;
  schedule: (l: Live) => void;
  /** Whether the space is still turned on here. Turning it off withdraws that before it stops the Manager. */
  hosted: () => boolean;
  observe: (l: Live) => void;
  /** Called once the Manager's new start is under way. */
  begun: () => void;
};

export async function refreshHostedApplications(l: Live, child: ManagerChild, deps: ApplicationRefresh): Promise<HostedManager> {
  const { command, generationCall, generationAttempts, retries, pending, refusal, stopChild, launch, schedule, hosted, observe, begun } = deps;
  const { space } = l.view;
  const work = await generationCall(child, randomUUID(), "inspect");
  const changed = () => new Error("the hosted Manager changed before its applications could be refreshed");
  const turnedOff = () => new HostedManagerRefusal("MANAGER_UNAVAILABLE", `${space} was turned off while its applications were being refreshed`, command(`run \`cotal daemon setup --space ${space}\` to turn it on again`));
  if (work === undefined || l.child !== child) throw changed();
  if (work.workflowsActive) return { ...l.view, reason: new HostedWorkflowsActive(space, work.runId).message };
  if (work.seats > 0) throw new HostedManagerRefusal("SEATS_ACTIVE", `hosted Manager for ${space} holds ${work.seats} active seat(s); its applications cannot be refreshed`, command(`stop the seats through Manager ${l.view.instanceId} in space ${space}, then run \`cotal daemon setup --space ${space}\``));
  if (pending() || generationAttempts.has(child) || l.refreshingApplications) throw refusal(space);
  l.stopping = true;
  if (l.healthTimer) { clearTimeout(l.healthTimer); l.healthTimer = undefined; }
  // Restart preparation waits for this attempt's rollback or retirement before using the child.
  return l.refreshingApplications = (async () => {
    let attempt: string | undefined, relaunched = false;
    try {
      await l.healthTask;
      if (pending() || generationAttempts.has(child)) throw refusal(space);
      if (l.child !== child) throw changed();
      attempt = randomUUID();
      retries.local(attempt); generationAttempts.set(child, attempt); // Holds this space's Manager only.
      const prepared = await generationCall(child, attempt, "prepare");
      if (prepared?.workflowsActive) return { ...l.view, reason: new HostedWorkflowsActive(space, prepared.runId).message };
      if (pending()) throw refusal(space);
      if (l.child !== child) throw changed();
      await stopChild(l);
      generationAttempts.delete(child);
      if (!hosted()) throw turnedOff();
      l.stopping = false;
      l.view = { ...l.view, state: "starting", restarts: l.view.restarts + 1 };
      l.starting = ownStart(l, launch(l).catch((error: unknown) => { l.startupFailure = managerStartupCode(error); throw error; }));
      relaunched = true;
      begun();
      return await l.starting;
    } catch (error) {
      if (relaunched) throw error;
      if (!hosted()) throw turnedOff();
      if (l.child) throw error;
      // The Manager has ended by itself, and its exit left the next start to this refresh.
      l.stopping = false;
      l.view = { ...l.view, reason: safeDiagnostic(error instanceof Error ? error.message : String(error)).slice(0, 1500) };
      schedule(l);
      return { ...l.view };
    } finally {
      // From its new start on, and once the space is turned off, `stopping` is set by whoever turned it off.
      if (!relaunched && hosted()) l.stopping = false;
      if (l.child === child) {
        try {
          if (attempt !== undefined) {
            try { await generationCall(child, attempt, "abort"); retries.settle(child, attempt); }
            catch (error) { retries.keep(child, attempt, error); }
          }
        } finally { observe(l); }
      }
    }
  })().finally(() => { l.refreshingApplications = undefined; });
}

/** No child alone is insufficient: an earlier or unverified host can leave agents behind. */
function refusedWithoutHost(home: string, row: Live): boolean {
  const { space, state, instanceId, registrationCleanup, lastExit } = row.view;
  if (state !== "refused" || row.child || row.exited || row.stopping || row.moving || instanceId || registrationCleanup || lastExit) return false;
  try {
    const cleanup = readManagerCleanup(home, space);
    return !existsSync(daemonManagerIntentFile(space, home)) && (!cleanup || cleanup.phase === "hosted" && !cleanup.instanceId)
      && !loadRemoteManagerInstanceId(daemonManagerRoot(space, home), space);
  } catch { return false; }
}

/** Reserve the size of the short fallback rows so replacing one never consumes the space for a later small list. */
function limitAgentInventory(observations: HostedAgents[]): HostedAgents[] {
  const encoded = (row: HostedAgents) => Buffer.byteLength(JSON.stringify(row));
  const bounded = observations.map(row => {
    const fallback: HostedAgents = row.state === "read" && row.agents.length ? {
      space: row.space, observedAt: row.observedAt, state: "unreadable", reason: "list-too-long", message: "The agent list is too long to show.",
    } : row;
    return { row, fallback, size: encoded(row), fallbackSize: encoded(fallback) };
  });
  let bytes = 2 + Math.max(0, bounded.length - 1) + bounded.reduce((sum, item) => sum + item.fallbackSize, 0);
  return bounded.map(({ row, fallback, size, fallbackSize }) => {
    const next = bytes + size - fallbackSize;
    if (next > HOSTED_AGENT_INVENTORY_BYTES && size > fallbackSize) return fallback;
    bytes = next;
    return row;
  });
}

export async function hostedAgentInventory(home: string, cachedOnly: boolean, attachingUnits: Promise<void> | undefined, live: ReadonlyMap<string, Live>, blockedUnits: ReadonlyMap<string, string>): Promise<HostedAgents[]> {
  if (attachingUnits) await attachingUnits;
  const observations = await Promise.all([...live.values()].filter(l => l.view.state !== "stopped").map(async l => {
    // Until a started Manager answers, the kept list is the one of the Manager before it.
    const unanswered = l.starting !== undefined && l.view.state !== "answering";
    if (cachedOnly && l.agents && l.child && !l.stopping && !unanswered) return l.agents;
    const child = l.child;
    const space = l.view.space;
    if (!blockedUnits.has(space) && refusedWithoutHost(home, l)) return { space, observedAt: new Date().toISOString(), state: "read" as const, agents: [] };
    // A host that is being started has no inventory to read yet, which is not the same as a running host that did not answer.
    const notRunning = (l.view.state === "starting" || l.view.state === "restarting") && (!child || l.starting !== undefined);
    try {
      // The launch already reads inventory after readiness. A booting child does not
      // answer this IPC, so status must not wait for its inventory timeout.
      if (!child || unanswered) throw new Error("Manager unavailable");
      const agents = await readHostedAgents(child);
      if (l.child !== child || l.stopping) throw new Error("Manager changed");
      const row: HostedAgents = { space, observedAt: new Date().toISOString(), state: "read" as const, agents };
      l.agents = row;
      return row;
    } catch {
      const row: HostedAgents = { space, observedAt: new Date().toISOString(), state: "unreadable" as const,
        ...(notRunning ? { message: "The Manager of this space is starting. Its agents are listed once it answers.", starting: true as const } : { message: "Could not read agents for this space." }) };
      // Kept only while it says something about this child. A move that gives up leaves the child and its last list in place.
      if (l.child === child && !l.stopping) l.agents = row;
      return row;
    }
  }));
  for (const space of blockedUnits.keys()) if (!observations.some(row => row.space === space)) observations.push({ space, observedAt: new Date().toISOString(), state: "unreadable", message: "Could not verify the retained Manager for this space." });
  return limitAgentInventory(observations);
}

/** What every hosted Manager runs and what ended there, for the accounts of this computer. Undefined while the service still
 *  takes its Managers back. */
export async function hostedProcesses(home: string, attachingUnits: Promise<void> | undefined, live: ReadonlyMap<string, Live>, blockedUnits: ReadonlyMap<string, string>): Promise<LocalProcesses[] | undefined> {
  if (attachingUnits) return undefined;
  const rows = await Promise.all([...live.values()].filter(l => l.view.state !== "stopped").map(async (l): Promise<LocalProcesses> => {
    const { child, view: { space } } = l;
    if (!blockedUnits.has(space) && refusedWithoutHost(home, l)) return { space, agents: [] };
    if (!child || (l.starting !== undefined && l.view.state !== "answering")) return { space };
    const read = await readHostedProcesses(child).catch(() => undefined);
    return read && l.child === child && !l.stopping ? { space, ...read } : { space };
  }));
  for (const space of blockedUnits.keys()) if (!rows.some(row => row.space === space)) rows.push({ space });
  return rows;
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

export function recoverHostedManagerCleanup(home: string, space: string, startupFailure: ManagerStartFailureCode | undefined): string | Promise<string | undefined> | undefined {
  const stale = readStaleManagerCleanup(home, space);
  if (!stale) return undefined;
  return (async () => {
    try {
      const saved = readManagerCleanup(home, space);
      if (saved?.phase === "unknown" || startupFailure === "manager-cleanup-repair-required")
        return STALE_MANAGER_CLEANUP;
      const recovered = await removeStaleManagerRegistration(stale, staleCleanupDeps(home, space));
      if (recovered.state !== "removed") return recovered.message;
    } catch (error) {
      if (isDiskFull(error)) throw error;
      return error instanceof Error ? error.message : STALE_MANAGER_CLEANUP;
    }
  })();
}

export function prepareHostedManagerCleanup(home: string, space: string, root: string, provider: string) {
  const savedCleanup = readManagerCleanup(home, space);
  const storeIdentity = workspaceSecretStore(root).identity;
  if (storeIdentity.kind !== "fs") throw new ManagerStartupError("local-state-error", "hosted Manager cleanup requires the original filesystem store identity");
  if (savedCleanup) {
    try { validateManagerCleanupAuthority(savedCleanup); } catch (error) { throw new ManagerStartupError("local-state-error", error instanceof Error ? error.message : String(error)); }
    if (savedCleanup.root !== root || savedCleanup.provider !== provider || JSON.stringify(savedCleanup.storeIdentity) !== JSON.stringify(storeIdentity))
      throw new ManagerStartupError("local-state-error", "the hosted Manager cleanup coordinates do not match this space's authority");
  } else {
    writeManagerCleanup(home, { version: 1, space, root, provider, storeIdentity, phase: "hosted" });
  }
  if (provider === "cotal") return retainManagerAuthorityRoute(workspaceSecretStore(root), userAuthStateDir(root, space, { readOnly: true }), space);
}

export function prepareHostedManagerRoot(home: string, space: string): string {
  const root = daemonManagerRoot(space, home);
  mkSecretDir(root);
  mkSecretDir(join(root, ".cotal"));
  writeDefaultPersonaForLaunch(root);
  return root;
}

export async function repairHostedManagerCleanup({ home, space, options, attachingUnits, blockedUnits, live, status, disconnect, refusalFile, start, notify, schedule }: {
  home: string;
  space: string;
  options?: { withdrawnOnly?: boolean; expected?: StaleCleanup };
  attachingUnits: Promise<void> | undefined;
  blockedUnits: ReadonlyMap<string, string>;
  live: Map<string, Live>;
  status: (space: string) => HostedManager;
  disconnect: (space: string) => Promise<unknown>;
  refusalFile: (space: string) => string;
  start: (space: string) => Promise<HostedManager>;
  notify: () => void;
  schedule: (live: Live) => void;
}): Promise<HostedManager & { readonly repair: StaleCleanupOutcome }> {
  await attachingUnits;
  if (options?.withdrawnOnly && existsSync(daemonManagerIntentFile(space, home))) throw new Error("This computer is set to host the space again.");
  if (options?.expected && readManagerCleanup(home, space)?.phase === "unknown") throw new Error("Previous cleanup was not confirmed.");
  const current = live.get(space);
  if (current?.starting) await current.starting;
  if (blockedUnits.has(space) || live.get(space)?.child) return { ...status(space), repair: { state: "kept", reason: "liveness-uncertain", message: "The hosted Manager must be verified dead before repairing its registration" } };
  if (!options?.expected && status(space).registrationCleanup === "pending" && !status(space).hostingIntent) {
    try { await disconnect(space); }
    catch (error) { return { ...status(space), repair: { state: "removed-unfinished", message: "Cotal couldn't finish this step.", detail: safeDiagnostic(String(error)) } }; }
    return { ...status(space), repair: { state: "removed", message: `The old registration in ${space} was removed and the space stays disconnected from this computer.` } };
  }
  const deps = staleCleanupDeps(home, space);
  if (deps.read() && current?.timer) { clearTimeout(current.timer); current.timer = undefined; }
  const expected = options?.expected;
  const outcome = await repairStaleCleanup({ ...deps,
    read: () => {
      const pair = deps.read();
      return !expected || (pair?.recorded === expected.recorded && pair.current === expected.current) ? pair : undefined;
    },
    rebind: (instance) => {
      deps.rebind(instance);
      rmSync(refusalFile(space), { force: true });
      live.delete(space);
    },
    start: async () => { if ((await start(space)).state !== "answering") throw new Error("The agent host did not start answering."); },
    finishDisconnect: async () => { await disconnect(space); },
  }).catch(error => {
    if (error instanceof StaleManagerAuthorityRefusal) {
      if (expected) throw error;
      return staleCleanupFailure(new StaleCleanupRefusal("authority", error.message));
    }
    return staleCleanupFailure(error);
  });
  notify();
  if (current && live.get(space) === current && current.view.state === "restarting" && !current.timer) schedule(current);
  return { ...status(space), repair: outcome };
}
