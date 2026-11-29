/**
 * What the background service is running, plus Restart and Remove, for the desktop app.
 * A result names a version and an installation kind, never a path. Restart asks while agents
 * are running. Remove asks even when none are. The plain remove, with no confirmation, remains
 * the uninstaller.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { CommandFailure, findMesh } from "@cotal-ai/workspace";
import { withAppMutation } from "./agent-app-admission.js";
import { queryDaemon, type QueryOptions } from "./client.js";
import { EndpointRefusal, type DaemonPaths } from "./endpoint.js";
import { applyUninstall, installationOwner, installedDaemonIdentity, preflightInstalledDaemon, startInstalled, stopInstalled } from "./install.js";

export interface ServicePortrait {
  readonly availability: "running" | "stopped" | "absent" | "unknown";
  readonly version: string | null;
  readonly kind: "app" | "cli" | null;
  readonly own: boolean;
  readonly agents: readonly string[] | null;
}

type Peer = Pick<QueryOptions, "peerUid" | "peerPid">;
type Confirmed = { readonly confirm?: boolean; readonly agents?: readonly string[] };
type StatusBody = {
  readonly version?: unknown;
  readonly managers?: readonly { readonly state?: unknown; readonly space?: unknown }[];
  readonly agents?: readonly { readonly space?: unknown; readonly state?: unknown; readonly agents?: readonly { readonly name?: unknown; readonly state?: unknown }[] }[];
};

const ABSENT: ServicePortrait = { availability: "absent", version: null, kind: null, own: false, agents: [] };

function versionOf(value: unknown): string | null {
  return typeof value === "string" && /^\d+\.\d+\.\d+$/.test(value) ? value : null;
}

function packageVersion(entry: string): string | null {
  try {
    const manifest = JSON.parse(readFileSync(join(dirname(dirname(entry)), "package.json"), "utf8")) as { name?: unknown; version?: unknown };
    return manifest.name === "cotal-ai" ? versionOf(manifest.version) : null;
  } catch { return null; }
}

/** The space's recorded display name. Absent when the mesh has none, or the registry cannot be read. */
function recordedSpaceName(space: string): string | undefined {
  try {
    const recorded = findMesh(space)?.catalogName?.trim();
    if (!recorded || recorded.length > 200 || /[\r\n]/.test(recorded)) return undefined;
    return recorded;
  } catch { return undefined; }
}

/** Stop keeps `Manager for <id>`. The service screen names that space's agent host. */
function listedAgents(status: StatusBody, shown: boolean): string[] | null {
  const names: string[] = [];
  for (const manager of status.managers ?? []) {
    if (manager.state !== "starting" || typeof manager.space !== "string") continue;
    const title = shown ? recordedSpaceName(manager.space) : undefined;
    names.push(!shown ? `Manager for ${manager.space}` : title ? `${title}'s agent host` : "A space's agent host is starting");
  }
  for (const inventory of status.agents ?? []) {
    if (inventory.state !== "read" || !Array.isArray(inventory.agents)) return null;
    const title = shown && typeof inventory.space === "string" ? recordedSpaceName(inventory.space) ?? inventory.space : undefined;
    for (const agent of inventory.agents) if (agent.state === "running" && typeof agent.name === "string") names.push(title ? `${agent.name} in ${title}` : agent.name);
  }
  return names;
}

async function readAgentLines(paths: DaemonPaths, opts: Peer, shown: boolean): Promise<string[] | undefined> {
  try {
    const reply = await queryDaemon({ paths, peerUid: opts.peerUid, peerPid: opts.peerPid });
    if (!reply.ok) return undefined;
    const names = listedAgents(reply.result, shown);
    return names === null ? undefined : names;
  } catch (error) {
    if (error instanceof EndpointRefusal && error.code === "NOT_RUNNING") return [];
    return undefined;
  }
}

/** Names of agents the daemon reports as running, plus a space whose Manager is still launching. Undefined when that list cannot be read. */
export async function runningAgentNames(paths: DaemonPaths, opts: Peer): Promise<string[] | undefined> {
  return readAgentLines(paths, opts, false);
}

function sameNames(expected: readonly string[], named: readonly string[] | undefined): boolean {
  return named !== undefined && named.length === expected.length && named.every((name, index) => name === expected[index]);
}

function unread(verb: "restarted" | "removed"): CommandFailure {
  return new CommandFailure("refused", "TARGET_UNAVAILABLE", `The running agents could not be read, so the background service was not ${verb}.`, { native: { code: "AGENTS_UNREADABLE" } });
}

function changedAgents(error: unknown): string[] | undefined {
  if (!(error instanceof CommandFailure) || error.code !== "CONFLICT" || error.native?.code !== "AGENTS_CHANGED") return undefined;
  const listed = error.native.detail && typeof error.native.detail === "object" ? (error.native.detail as { agents?: unknown }).agents : undefined;
  return Array.isArray(listed) ? listed.map(String) : undefined;
}

/** The version, the installation kind, whether it is running, and the agents. Never a path. */
export async function servicePortrait(paths: DaemonPaths, home: string | undefined, opts: Peer): Promise<ServicePortrait> {
  let identity: ReturnType<typeof installedDaemonIdentity>;
  try { identity = installedDaemonIdentity(paths, home); }
  catch (error) {
    if (error instanceof CommandFailure && error.code === "TARGET_NOT_FOUND") return ABSENT;
    return { availability: "unknown", version: null, kind: null, own: false, agents: null };
  }
  const kind = installationOwner(identity.installedEntry).kind;
  const installed = packageVersion(identity.installedEntry);
  try {
    const reply = await queryDaemon({ paths, peerUid: opts.peerUid, peerPid: opts.peerPid });
    if (!reply.ok) return { availability: "unknown", version: installed, kind, own: identity.same, agents: null };
    const names = listedAgents(reply.result, true);
    return { availability: "running", version: versionOf(reply.result.version) ?? installed, kind, own: identity.same, agents: names };
  } catch (error) {
    if (error instanceof EndpointRefusal && error.code === "NOT_RUNNING") return { availability: "stopped", version: installed, kind, own: identity.same, agents: [] };
    return { availability: "unknown", version: installed, kind, own: identity.same, agents: null };
  }
}

/** Stop the recorded service and start it again. A running agent list is named first and is not restarted until that same list is confirmed. */
export async function restartDesktopService(req: Confirmed, paths: DaemonPaths, home: string | undefined, opts: Peer): Promise<{ state: "needs-confirm"; agents: readonly string[] } | { state: "restarted"; unit: string }> {
  const portrait = await servicePortrait(paths, home, opts);
  if (portrait.availability === "absent") throw new CommandFailure("refused", "TARGET_NOT_FOUND", "No background service is set up.", { native: { code: "SERVICE_ABSENT" } });
  if (!portrait.own) throw new CommandFailure("refused", "CONFLICT", "Another copy of Cotal runs the background service, so it was not restarted.", { native: { code: "SERVICE_KEPT" } });
  if (portrait.availability === "unknown" || portrait.agents === null) throw unread("restarted");
  const agents = portrait.agents;
  if (agents.length || req.confirm === true) {
    if (req.confirm !== true || !sameNames(agents, req.agents)) return { state: "needs-confirm", agents };
  }
  return withAppMutation(paths, () => restartHeld(paths, home, opts, agents));
}

/** Stop and start under the app lock. `startInstalled` is called with resume, so automatic start is on and a person's stop is cleared. */
async function restartHeld(paths: DaemonPaths, home: string | undefined, opts: Peer, agents: readonly string[]): Promise<{ state: "needs-confirm"; agents: readonly string[] } | { state: "restarted"; unit: string }> {
  try { await stopInstalled(paths, home, agents, () => readAgentLines(paths, opts, true)); }
  catch (error) {
    const next = changedAgents(error);
    if (next) return { state: "needs-confirm", agents: next };
    const after = await servicePortrait(paths, home, opts);
    if (after.availability !== "stopped") throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "The background service could not be restarted.", { native: { code: "RESTART_FAILED" }, cause: error });
  }
  try {
    const started = await startInstalled(paths, home, undefined, undefined, true);
    return { state: "restarted", unit: started.unit };
  } catch (error) {
    throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "The background service stopped, and it did not start again.", { native: { code: "RESTART_STOPPED" }, cause: error });
  }
}

/** The uninstaller sends remove with no confirmation. The window sends the agent list it showed. */
async function removeUnconfirmed(paths: DaemonPaths, home: string | undefined): Promise<{ state: "absent" | "kept" | "removed"; unit?: string; installed?: string }> {
  if (!preflightInstalledDaemon(paths, home)) return { state: "absent" };
  const identity = installedDaemonIdentity(paths, home);
  if (!identity.same) return { state: "kept", installed: identity.installed };
  const removed = await applyUninstall(paths, home);
  return { state: removed.state, unit: removed.unit };
}

/** Remove this installation's service after the window has shown what stops and what stays. */
export async function removeDesktopService(req: Confirmed, paths: DaemonPaths, home: string | undefined, opts: Peer): Promise<{ state: "absent" | "kept" | "removed" | "needs-confirm"; unit?: string; agents?: readonly string[] }> {
  if (req.confirm !== true) return withAppMutation(paths, () => removeUnconfirmed(paths, home));
  const portrait = await servicePortrait(paths, home, opts);
  if (portrait.availability === "absent") return { state: "absent" };
  if (!portrait.own) return { state: "kept" };
  if (portrait.availability === "unknown" || portrait.agents === null) throw unread("removed");
  if (!sameNames(portrait.agents, req.agents)) return { state: "needs-confirm", agents: portrait.agents };
  return withAppMutation(paths, async () => {
    const fresh = await readAgentLines(paths, opts, true);
    if (fresh === undefined) throw unread("removed");
    if (!sameNames(fresh, req.agents)) return { state: "needs-confirm", agents: fresh };
    try {
      const removed = await applyUninstall(paths, home);
      return { state: removed.state, unit: removed.unit };
    } catch (error) {
      const after = await servicePortrait(paths, home, opts);
      if (after.availability === "absent") return { state: "removed" };
      throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "The background service could not be removed.", { native: { code: "REMOVE_FAILED" }, cause: error });
    }
  });
}

export async function manageDesktopService(req: { readonly op: "service" } | ({ readonly op: "restart" | "remove-service" } & Confirmed), paths: DaemonPaths, home: string | undefined, opts: Peer): Promise<ServicePortrait | { state: string; unit?: string; agents?: readonly string[] }> {
  if (req.op === "service") return servicePortrait(paths, home, opts);
  if (req.op === "restart") return restartDesktopService(req, paths, home, opts);
  return removeDesktopService(req, paths, home, opts);
}
