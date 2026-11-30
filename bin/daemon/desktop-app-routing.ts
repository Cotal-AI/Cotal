import { randomUUID } from "node:crypto";
import type { Socket } from "node:net";
import { CommandFailure, isCommandFailure } from "@cotal-ai/workspace";
import { agentApps, agentAppRequest, desktopMaintenanceContext, type AgentApp, type AgentAppRequest, type AgentAppResult, type AppManagement, type ServiceAppResult, type TypedAppInstall } from "./desktop-agent-apps.js";
import { probeMaintenance, runMaintenance, type MaintenanceContext, type MaintenanceOutcome } from "./agent-app-maintenance/index.js";
import { ClosedPeerRefusal, EmptyLifetimeRefusal, openVerified, type QueryOptions } from "./client.js";
import { DAEMON_PROTOCOL_VERSION, EndpointRefusal, ensureStateDir, MAX_LINE_BYTES } from "./endpoint.js";
import { installationOwner, installedDaemonIdentity, installedDaemonActivity, nativeDaemonPresence, preflightInstalledDaemon } from "./install.js";
import { excludeLifetime, processBirth, readLifetimeRecord } from "./lifetime.js";
import { encode, type DaemonResponse } from "./protocol.js";
import { withAppMutation } from "./agent-app-admission.js";

type Target = Pick<QueryOptions, "paths" | "peerUid" | "peerPid"> & { readonly home?: string; readonly version: string };
type BlockedManagement = Exclude<AppManagement, "service" | "local">;
type Generation = { readonly pid: number; readonly start: string; readonly receiptKey: string };
type ServiceRoute = { management: "service"; socket: Socket; generation: Generation };
type ServiceOwner = NonNullable<AgentAppResult["serviceOwner"]>;
type Route = ServiceRoute | { management: "local" | BlockedManagement; serviceOwner?: ServiceOwner };

const refusals = {
  "version-conflict": ["APP_VERSION_CONFLICT", "The app and the background service are different versions."],
  "older-service": ["APP_OLDER_SERVICE", "This background service is too old to manage agent apps here."],
  foreground: ["APP_FOREGROUND", "Cotal is running without an installed background service."],
  "unrecorded-service": ["APP_UNRECORDED_SERVICE", "This copy of Cotal can't verify the background service."],
  "no-user-services": ["APP_NO_USER_SERVICES", "Cotal can't reach this Linux session's user services."],
  "other-copy": ["APP_OTHER_COPY", "Another copy of Cotal owns the background service."],
  checking: ["APP_OWNER_CHECKING", "The background service is still changing. Nothing was changed."],
} as const satisfies Record<BlockedManagement, readonly [string, string]>;

class AppOwnerRefusal extends CommandFailure {
  constructor(readonly management: BlockedManagement, readonly serviceOwner?: ServiceOwner) {
    const [code, message] = refusals[management];
    super("refused", "LIFECYCLE_BLOCKED", message, { native: { code, ...(serviceOwner ? { detail: { owner: serviceOwner } } : {}) } });
  }
}

function nativeRefusal(error: unknown): BlockedManagement {
  return process.platform === "linux" && isCommandFailure(error) && error.code === "DEPENDENCY_UNAVAILABLE"
    ? "no-user-services" : "unrecorded-service";
}

/** A lost socket alone is never permission to run the operation in this process. */
async function route(target: Target): Promise<Route> {
  const { paths, home } = target;
  let receiptKey: string | undefined;
  try {
    if (preflightInstalledDaemon(paths, home)) {
      const identity = installedDaemonIdentity(paths, home);
      if (!identity.same) return { management: "other-copy", serviceOwner: installationOwner(identity.installedEntry) };
      receiptKey = identity.receiptKey;
    }
  } catch (error) { return { management: nativeRefusal(error) }; }
  try {
    const before = readLifetimeRecord(paths.lock);
    const socket = await openVerified({ ...target, timeoutMs: 3000 });
    if (receiptKey !== undefined) {
      const after = readLifetimeRecord(paths.lock);
      if (before?.start && before.pid === after?.pid && before.start === after.start)
        return { management: "service", socket, generation: { pid: before.pid, start: before.start, receiptKey } };
      socket.destroy();
      return { management: "checking" };
    }
    socket.destroy();
    return { management: "foreground" };
  } catch (error) {
    if (error instanceof ClosedPeerRefusal || error instanceof EmptyLifetimeRefusal
      || (error instanceof Error && "code" in error && error.code === "ETIMEDOUT")) return { management: "checking" };
    if (!(error instanceof EndpointRefusal) || error.code !== "NOT_RUNNING") return { management: "unrecorded-service" };
  }
  try {
    ensureStateDir(paths);
    const held = excludeLifetime(paths.lock);
    try {
      // An existing unrecorded job or unverifiable native observation cannot enable mutations.
      if (!preflightInstalledDaemon(paths, home)) {
        const presence = nativeDaemonPresence(paths, home);
        if (presence !== "absent") return { management: presence === "unavailable" ? "no-user-services" : "unrecorded-service" };
      } else {
        const identity = installedDaemonIdentity(paths, home);
        if (!identity.same) return { management: "other-copy", serviceOwner: installationOwner(identity.installedEntry) };
        const activity = installedDaemonActivity(paths, home);
        if (activity !== "stopped") return { management: activity === "transition" ? "checking"
          : activity === "unavailable" ? "no-user-services" : "unrecorded-service" };
      }
      return { management: "local" };
    } finally { held.release(); }
  } catch (error) {
    return { management: error instanceof EndpointRefusal && error.code === "LOCK_HELD" ? "checking" : nativeRefusal(error) };
  }
}

function replyFailure(code: string): CommandFailure {
  if (code === "CONFLICT") return new AppOwnerRefusal("version-conflict");
  if (["UNKNOWN_FIELD", "BAD_FIELD", "UNKNOWN_OP", "BAD_VERSION"].includes(code)) return new AppOwnerRefusal("older-service");
  if (code === "LIFECYCLE_BLOCKED") return new AppOwnerRefusal("unrecorded-service");
  return new CommandFailure("failed", "OPERATION_FAILED", "The agent app operation could not finish.");
}

function exchange(socket: Socket, req: AgentAppRequest, appVersion: string, progress: (line: string) => void): Promise<ServiceAppResult> {
  return new Promise((resolve, reject) => {
    const id = randomUUID();
    const finish = (error?: Error, result?: ServiceAppResult) => {
      clearTimeout(timeout);
      socket.destroy();
      if (error) reject(error); else resolve(result!);
    };
    const lost = () => finish(new CommandFailure("unknown", "OPERATION_UNKNOWN", "The background service did not confirm the result. Choose Check again before trying again."));
    const timeout = setTimeout(lost, req.op === "agent-apps" ? 90_000 : 1050_000);
    let pending = "";
    socket.setEncoding("utf8").on("data", (chunk: string) => {
      pending += chunk;
      for (let eol = pending.indexOf("\n"); eol >= 0; eol = pending.indexOf("\n")) {
        const line = pending.slice(0, eol);
        pending = pending.slice(eol + 1);
        if (Buffer.byteLength(line) + 1 > MAX_LINE_BYTES) return lost();
        let frame: DaemonResponse;
        try { frame = JSON.parse(line) as DaemonResponse; } catch { return lost(); }
        if (!frame || frame.v !== DAEMON_PROTOCOL_VERSION || frame.id !== id) return lost();
        if (frame.ok === false) {
          if (!frame.error || typeof frame.error.code !== "string") return lost();
          return finish(replyFailure(frame.error.code));
        }
        if (frame.ok !== true) return lost();
        if ("event" in frame) {
          if (frame.event !== "agent-app-progress" || typeof frame.line !== "string") return lost();
          progress(frame.line);
        } else {
          const result = frame.result as ServiceAppResult;
          if (!result || typeof result !== "object") return lost();
          if (req.op !== "agent-apps") return "app" in result ? finish(undefined, result) : lost();
          if (!("apps" in result) || !Array.isArray(result.apps) || result.management !== "service") return lost();
          if (result.serviceAppPickup !== true) return finish(new AppOwnerRefusal("older-service"));
          return finish(undefined, result);
        }
      }
      if (Buffer.byteLength(pending) >= MAX_LINE_BYTES) lost();
    });
    socket.once("error", lost);
    socket.once("end", lost);
    socket.once("close", lost);
    socket.write(encode({ v: DAEMON_PROTOCOL_VERSION, id, appVersion, ...req }));
  });
}

type Progress = (line: string) => void;

function publicResult(result: ServiceAppResult): AgentAppResult {
  if ("apps" in result) return { apps: result.apps, management: result.management };
  return { app: result.app, ...(result.pathAdded ? { pathAdded: result.pathAdded } : {}) };
}

function assertGeneration(target: Target, generation: Generation): void {
  const identity = installedDaemonIdentity(target.paths, target.home);
  if (!identity.same) throw new AppOwnerRefusal("other-copy", installationOwner(identity.installedEntry));
  if (identity.receiptKey !== generation.receiptKey) throw new AppOwnerRefusal("unrecorded-service");
  const owner = readLifetimeRecord(target.paths.lock);
  if (owner?.pid !== generation.pid || owner.start !== generation.start || processBirth(owner.pid) !== owner.start)
    throw new AppOwnerRefusal("checking");
}

async function serviceInventory(target: Target, refresh: boolean, expected?: Generation): Promise<{ result: ServiceAppResult; generation: Generation }> {
  const current = await route(target);
  if (current.management !== "service") throw new AppOwnerRefusal(current.management === "local" ? "checking" : current.management, current.serviceOwner);
  try {
    if (expected && (current.generation.pid !== expected.pid || current.generation.start !== expected.start || current.generation.receiptKey !== expected.receiptKey))
      throw new AppOwnerRefusal("checking");
    const result = await exchange(current.socket, { op: "agent-apps", ...(refresh ? { refresh: true } : {}) }, target.version, () => {});
    assertGeneration(target, current.generation);
    return { result, generation: current.generation };
  } finally { current.socket.destroy(); }
}

/** Old services cannot attest to an in-place observation. Never fall back to a restart. */
function pickupResult(result: ServiceAppResult): NonNullable<AgentAppResult["serviceRefresh"]> {
  return result.serviceRefresh?.state === "refreshed" ? { state: "refreshed" } : { state: "pending", reason: "unconfirmed" };
}

async function listApps(target: Target, req: Extract<AgentAppRequest, { op: "agent-apps" }>, progress: Progress): Promise<AgentAppResult> {
  const current = await route(target);
  if (current.management !== "service") return { apps: await agentApps(), management: current.management, ...(current.serviceOwner ? { serviceOwner: current.serviceOwner } : {}) };
  const result = await exchange(current.socket, req, target.version, progress);
  if (!req.refresh) return publicResult(result);
  assertGeneration(target, current.generation);
  return { ...publicResult(result), serviceRefresh: pickupResult(result) };
}

async function installApp(target: Target, req: Extract<AgentAppRequest, { op: "agent-app-install" }>, progress: Progress, typed?: TypedAppInstall): Promise<AgentAppResult> {
  // The bridge holds mutation admission from installation through the readiness observation.
  return withAppMutation(target.paths, async () => {
    const selected = await route(target);
    if (selected.management === "service") {
      await exchange(selected.socket, { op: "agent-apps" }, target.version, () => {});
      assertGeneration(target, selected.generation);
    } else if (selected.management !== "local") throw new AppOwnerRefusal(selected.management, selected.serviceOwner);
    const result = publicResult(await agentAppRequest(req, selected.management, progress, typed));
    try {
      const current = selected.management === "service" ? selected.generation : await startedService(target);
      if (!current) return result;
      const { result: installed } = await serviceInventory(target, true, current);
      return { ...result, serviceRefresh: pickupResult(installed) };
    } catch (error) {
      return { ...result, serviceRefresh: { state: "pending", reason: "unconfirmed" },
        ...(error instanceof AppOwnerRefusal && error.serviceOwner ? { serviceOwner: error.serviceOwner } : {}) };
    }
  });
}

async function updateApp(target: Target, name: string, version: string, stage: NonNullable<MaintenanceContext["stage"]>, signal: AbortSignal): Promise<MaintenanceOutcome & { app?: AgentApp }> {
  return withAppMutation(target.paths, async () => {
    const selected = await route(target);
    if (selected.management === "service") {
      await exchange(selected.socket, { op: "agent-apps" }, target.version, () => {});
    } else if (selected.management !== "local") return { state: "refused", code: "conflict" };
    const assertOwner = async () => {
      signal.throwIfAborted();
      if (selected.management === "service") return assertGeneration(target, selected.generation);
      const fresh = await route(target);
      if (fresh.management === "service") fresh.socket.destroy();
      if (fresh.management !== "local") throw new AppOwnerRefusal("checking");
      signal.throwIfAborted();
    };
    await assertOwner();
    const host = await desktopMaintenanceContext(target.paths.state, signal, { stage, assertOwner });
    const app = host?.appFor(name);
    if (!host || !app) return { state: "refused", code: "unsupported" };
    const outcome = await runMaintenance(app, "update", host.ctx, version);
    if (outcome.state !== "succeeded") return outcome;
    const confirmed = await host.observe(name);
    if (confirmed.state === "missing" || confirmed.version !== outcome.version) return { state: "unknown", code: "failed" };
    const { update } = await probeMaintenance(app, host.ctx);
    return { ...outcome, app: { ...confirmed, update } };
  });
}

/** Retained Desktop sessions use the same ownership checks and exclusion as the legacy bridge. */
export function desktopAgentAppHost(target: Target) {
  return {
    async list(refresh?: true) {
      const result = await desktopAppRequest(target, { op: "agent-apps", ...(refresh ? { refresh } : {}) }, () => {});
      if (!("apps" in result)) throw new Error("Cotal could not read agent apps.");
      return result;
    },
    async install(app: string, stage: TypedAppInstall["stage"], signal: AbortSignal) {
      const result = await installApp(target, { op: "agent-app-install", name: app }, () => {}, { stage, signal, stateDir: target.paths.state });
      if (!("app" in result)) throw new Error("Cotal could not confirm the installation.");
      return result;
    },
    async maintenance(names: readonly string[], signal: AbortSignal) {
      if (!names.length || signal.aborted) return [];
      try {
        const host = await desktopMaintenanceContext(target.paths.state, signal);
        if (!host) return [];
        return await Promise.all(names.map(async name => {
          const app = host.appFor(name);
          return [name, app && await probeMaintenance(app, host.ctx)] as const;
        }));
      } catch { return []; }
    },
    update(app: string, version: string, stage: NonNullable<MaintenanceContext["stage"]>, signal: AbortSignal) {
      return updateApp(target, app, version, stage, signal);
    },
  };
}

async function startedService(target: Target): Promise<Generation | undefined> {
  const current = await route(target);
  if (current.management === "other-copy") throw new AppOwnerRefusal(current.management, current.serviceOwner);
  if (current.management !== "service") return undefined;
  current.socket.destroy();
  return current.generation;
}

export async function desktopAppRequest(target: Target, req: AgentAppRequest, progress: Progress): Promise<AgentAppResult> {
  if (req.op === "agent-apps") {
    try { return await listApps(target, req, progress); }
    catch (error) {
      if (error instanceof AppOwnerRefusal) return { apps: await agentApps(), management: error.management, ...(error.serviceOwner ? { serviceOwner: error.serviceOwner } : {}) };
      throw error;
    }
  }
  if (req.op === "agent-app-install") return installApp(target, req, progress);
  const selected = await route(target);
  // Service sign-in acquires admission inside the service. Never replay it after a lost reply.
  if (selected.management === "service") {
    try {
      await serviceInventory(target, false, selected.generation);
      return publicResult(await exchange(selected.socket, req, target.version, progress));
    } finally { selected.socket.destroy(); }
  }
  if (selected.management !== "local") throw new AppOwnerRefusal(selected.management, selected.serviceOwner);
  return withAppMutation(target.paths, async () => {
    // Revalidate after admission. The app gate, not the lifetime lock, covers the maker process.
    const admitted = await route(target);
    if (admitted.management === "service") {
      admitted.socket.destroy();
      throw new AppOwnerRefusal("checking");
    }
    if (admitted.management !== "local") throw new AppOwnerRefusal(admitted.management, admitted.serviceOwner);
    return publicResult(await agentAppRequest(req, "local", progress));
  });
}
