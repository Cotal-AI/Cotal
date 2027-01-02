import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { Socket } from "node:net";
import { CommandFailure, isCommandFailure } from "@cotal-ai/workspace";
import { agentApps, agentAppRequest, SIGN_IN_CANCELLED, SIGN_IN_TIMED_OUT, type AgentApp, type AgentAppRequest, type AgentAppResult, type AppManagement, type ServiceAppResult } from "./desktop-agent-apps.js";
import { ClosedPeerRefusal, EmptyLifetimeRefusal, openVerified, queryDaemon, type QueryOptions } from "./client.js";
import { DAEMON_PROTOCOL_VERSION, EndpointRefusal, ensureStateDir, MAX_LINE_BYTES } from "./endpoint.js";
import { installationOwner, installedDaemon, installedDaemonIdentity, installedDaemonActivity, nativeDaemonPresence } from "./install.js";
import { excludeLifetime, processBirth, readLifetimeRecord } from "./lifetime.js";
import { encode, type AgentAppApproval, type CancelResult, type DaemonResponse } from "./protocol.js";
import { isCodexDeviceApproval } from "./agent-app-sign-in-elsewhere.js";
import { APP_CHANGE_RUNNING, AppChangeRunning, appChangeRunning, withAppChange, withAppRequest, withServiceChange } from "./agent-app-admission.js";
import { cancelled, unlessStopped } from "./cancelled.js";
import { discoverDesktopApplicationPath, serviceApplicationPath } from "./desktop-path.js";
import { compareVersions } from "./installation-version.js";

type Target = Pick<QueryOptions, "paths" | "peerUid" | "peerPid"> & { readonly home?: string; readonly version: string };
type BlockedManagement = Exclude<AppManagement, "service" | "local">;
type Generation = { readonly pid: number; readonly start: string; readonly receiptKey: string };
type ServiceRoute = { management: "service"; socket: Socket; generation: Generation; protocolVersion: string };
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

/** The system's own service list did not answer. Only on Linux is that a login session without user services. */
const unread: BlockedManagement = process.platform === "linux" ? "no-user-services" : "unrecorded-service";

/** A lost socket alone is never permission to run the operation in this process. */
async function route(target: Target): Promise<Route> {
  const { paths, home } = target;
  let receiptKey: string | undefined;
  try {
    const identity = installedDaemon(paths, home);
    if (identity) {
      if (!identity.same) return { management: "other-copy", serviceOwner: installationOwner(identity.installedEntry) };
      receiptKey = identity.receiptKey;
    }
  } catch (error) { return { management: nativeRefusal(error) }; }
  try {
    const observed = process.platform === "linux" && receiptKey !== undefined ? await queryDaemon({ ...target, timeoutMs: 3000 }) : undefined;
    const before = readLifetimeRecord(paths.lock);
    const socket = await openVerified({ ...target, timeoutMs: 3000 });
    if (receiptKey !== undefined) {
      const after = readLifetimeRecord(paths.lock);
      if (before?.start && before.pid === after?.pid && before.start === after.start && (!observed?.ok || observed.result.pid === before.pid)) {
        const protocolVersion = observed?.ok && observed.result.protocol === DAEMON_PROTOCOL_VERSION ? observed.result.version : target.version;
        return { management: "service", socket, protocolVersion, generation: { pid: before.pid, start: before.start, receiptKey } };
      }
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
    // The app asks for this list when it opens, also on a computer that Cotal was never set up on, and looking leaves nothing behind
    // there. Without the service's folder there is no lock to hold and no record to read, so only the system itself can name a service.
    if (process.platform !== "win32" && !existsSync(paths.state)) {
      const presence = nativeDaemonPresence(paths, home, true);
      // A service that somebody starts by hand makes the folder and takes its lock before it answers, and the system does not name it.
      return { management: presence !== "absent" ? presence === "unavailable" ? unread : "unrecorded-service" : existsSync(paths.state) ? "checking" : "local" };
    }
    ensureStateDir(paths);
    // The service's lock is tried and let go again. Asking the system takes a second or two on Windows, and a service that starts
    // meanwhile gives up when its lock is taken. One that did start holds the lock by the second try.
    const noneHoldsIt = () => excludeLifetime(paths.lock).release();
    noneHoldsIt();
    // An existing unrecorded job or unverifiable native observation cannot enable mutations.
    const identity = installedDaemon(paths, home);
    if (!identity) {
      const presence = nativeDaemonPresence(paths, home);
      if (presence !== "absent") return { management: presence === "unavailable" ? unread : "unrecorded-service" };
    } else {
      if (!identity.same) return { management: "other-copy", serviceOwner: installationOwner(identity.installedEntry) };
      const activity = installedDaemonActivity(paths, home);
      noneHoldsIt();
      if (activity !== "stopped") return { management: activity === "transition" ? "checking"
        : activity === "unavailable" ? unread : "unrecorded-service" };
    }
    noneHoldsIt();
    return { management: "local" };
  } catch (error) {
    return { management: error instanceof EndpointRefusal && error.code === "LOCK_HELD" ? "checking" : nativeRefusal(error) };
  }
}

function replyFailure(code: string, message?: string, outcome?: string, appMutation = false): CommandFailure {
  if (code === "CONFLICT") return appMutation
    ? new CommandFailure("refused", "CONFLICT", message ?? "This agent app changed before the operation. Nothing else was changed.")
    : new AppOwnerRefusal("version-conflict");
  if (["UNKNOWN_FIELD", "BAD_FIELD", "UNKNOWN_OP", "BAD_VERSION"].includes(code)) return new AppOwnerRefusal("older-service");
  if (code === "LIFECYCLE_BLOCKED") return new AppOwnerRefusal("unrecorded-service");
  if (code === "SEATS_ACTIVE") return new CommandFailure("refused", "LIFECYCLE_BLOCKED", message ?? "Running agents must stop before this app can be removed.", { native: { code } });
  if (code === "UNSUPPORTED") return new CommandFailure("refused", "UNSUPPORTED", message ?? "This agent app operation is not supported on this computer.");
  if (code === "DEPENDENCY_UNAVAILABLE") return new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", message ?? "Cotal could not verify this agent app. Nothing was changed.");
  if (code === "OPERATION_UNKNOWN" || outcome === "unknown") return new CommandFailure("unknown", "OPERATION_UNKNOWN", message ?? "The agent app changed, but Cotal could not confirm its current state. Check again before trying another change.");
  if (appMutation && code === "OPERATION_FAILED" && message) return new CommandFailure("failed", "OPERATION_FAILED", message);
  return new CommandFailure("failed", "OPERATION_FAILED", "The agent app operation could not finish.");
}

/** How long a stopped change has to say how it ended. The app ends this process two seconds later. */
const STOP_ANSWER_MS = 8_000;

/** One request to the service. Stopping a read gives it up. A change is stopped by the name the service gave it, and this request's
 *  own answer then says how it ended: stopped, or finished first. Without that answer in time the end is unknown. */
function exchange(target: Target, service: ServiceRoute, req: AgentAppRequest, progress: Progress, signal?: AbortSignal): Promise<ServiceAppResult> {
  const { socket } = service;
  return new Promise((resolve, reject) => {
    const id = randomUUID();
    let change: string | undefined;
    let waiting: ReturnType<typeof setTimeout> | undefined;
    const finish = (error?: Error, result?: ServiceAppResult) => {
      clearTimeout(timeout);
      clearTimeout(waiting);
      signal?.removeEventListener("abort", stop);
      socket.destroy();
      if (error) reject(error); else resolve(result!);
    };
    const stopNamed = () => { if (change) void stopChange(target, service, change).catch(() => {}); };
    const stop = () => {
      if (req.op === "agent-apps" || looks) return finish(cancelled());
      waiting = setTimeout(() => finish(new CommandFailure("unknown", "OPERATION_UNKNOWN", "Cotal stopped waiting, and can’t tell whether this finished. Check where it stands before you try again.")), STOP_ANSWER_MS);
      stopNamed();
    };
    const lost = () => finish(new CommandFailure("unknown", "OPERATION_UNKNOWN", "The background service did not confirm the result. Choose Check again before trying again."));
    const timeout = setTimeout(lost, req.op === "agent-apps" ? 90_000 : 1050_000);
    let pending = "";
    const elsewhere = req.op === "agent-app-sign-in" && req.elsewhere;
    const looks = req.op === "agent-app-sign-out" && "check" in req;
    let approved = false;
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
          if (frame.error.code === "LIFECYCLE_BLOCKED" && frame.error.detail?.cause === APP_CHANGE_RUNNING) return finish(new AppChangeRunning());
          if (req.op === "agent-app-sign-out" && frame.error.detail?.cause === "SIGN_OUT_INCOMPLETE")
            return finish(new CommandFailure("refused", "LIFECYCLE_BLOCKED", frame.error.message ?? "Cotal couldn't confirm the affected agents. Choose Check again.", { native: { code: "SIGN_OUT_INCOMPLETE", detail: { recovery: "check-again" } } }));
          if (frame.error.code === "USAGE_INVALID" && frame.error.detail?.cause === "CANCELLED")
            return finish(cancelled(req.op === "agent-app-sign-in" ? SIGN_IN_CANCELLED : frame.error.message));
          if (req.op === "agent-app-sign-in" && frame.error.code === "OPERATION_FAILED" && frame.error.detail?.cause === "TIMED_OUT")
            return finish(new CommandFailure("failed", "OPERATION_FAILED", SIGN_IN_TIMED_OUT, { native: { code: "TIMED_OUT" } }));
          if (req.op === "agent-app-setup" && (frame.error.code === "OPERATION_FAILED" || frame.error.code === "TARGET_NOT_FOUND") && typeof frame.error.message === "string")
            return finish(new CommandFailure(frame.error.code === "OPERATION_FAILED" ? "failed" : "refused", frame.error.code, frame.error.message, typeof frame.error.remedy === "string" ? { remedy: frame.error.remedy } : {}));
          if (elsewhere && frame.error.code === "OPERATION_FAILED" && typeof frame.error.message === "string")
            return finish(new CommandFailure("failed", "OPERATION_FAILED", frame.error.message));
          return finish(replyFailure(frame.error.code, frame.error.message, frame.error.outcome, req.op === "agent-app-update" || req.op === "agent-app-remove"));
        }
        if (frame.ok !== true) return lost();
        if ("event" in frame) {
          if (frame.event !== "agent-app-progress" || typeof frame.line !== "string") return lost();
          // A change's name counts only in the form the service mints. The app itself is told a sign-in's.
          const minted = req.op !== "agent-apps" && typeof frame.attempt === "string" && /^[A-Za-z0-9_-]{22}$/.test(frame.attempt) ? frame.attempt : undefined;
          if (minted && !change) { change = minted; if (signal?.aborted) stopNamed(); }
          const attempt = req.op === "agent-app-sign-in" ? minted : undefined;
          if (elsewhere) {
            if (approved || req.name !== "codex" || !attempt || !isCodexDeviceApproval(frame.approval)) return lost();
            approved = true;
            progress(frame.line, attempt, frame.approval);
          } else progress(frame.line, attempt);
        } else {
          const result = frame.result as ServiceAppResult;
          if (!result || typeof result !== "object") return lost();
          if (req.op !== "agent-apps") return "app" in result ? finish(undefined, result) : lost();
          if (!("apps" in result) || !Array.isArray(result.apps) || result.management !== "service") return lost();
          if (result.serviceAppPickup !== true) return finish(new AppOwnerRefusal("older-service"));
          if (result.serviceRefreshNeeded === true && (!Array.isArray(result.serviceAppDirs) || !result.serviceAppDirs.every(dir => typeof dir === "string"))) return lost();
          return finish(undefined, result);
        }
      }
      if (Buffer.byteLength(pending) >= MAX_LINE_BYTES) lost();
    });
    socket.once("error", lost);
    socket.once("end", lost);
    socket.once("close", lost);
    if (signal?.aborted) return finish(cancelled());
    signal?.addEventListener("abort", stop, { once: true });
    socket.write(encode({ v: DAEMON_PROTOCOL_VERSION, id, appVersion: service.protocolVersion, ...req }));
  });
}

type Progress = (line: string, attempt?: string, approval?: AgentAppApproval) => void;

/** A service of another version removes by its own list, which may name more than this version says goes. */
const otherVersion = (target: Target, service: ServiceRoute): boolean => service.protocolVersion !== target.version;

function publicResult(result: ServiceAppResult, other = false): AgentAppResult {
  const shown = (app: AgentApp): AgentApp => {
    if (!other) return app;
    const { remove: _remove, removeAfterUpdate: _afterUpdate, ...kept } = app;
    return kept;
  };
  if ("apps" in result) return { apps: result.apps.map(shown), management: result.management };
  return { app: shown(result.app), ...(result.pathAdded ? { pathAdded: result.pathAdded } : {}), ...(result.otherCopy ? { otherCopy: true } : {}), ...(result.signOut ? { signOut: result.signOut } : {}) };
}

function assertGeneration(target: Target, generation: Generation): void {
  const identity = installedDaemonIdentity(target.paths, target.home);
  if (!identity.same) throw new AppOwnerRefusal("other-copy", installationOwner(identity.installedEntry));
  if (identity.receiptKey !== generation.receiptKey) throw new AppOwnerRefusal("unrecorded-service");
  const owner = readLifetimeRecord(target.paths.lock);
  if (owner?.pid !== generation.pid || owner.start !== generation.start || processBirth(owner.pid) !== owner.start)
    throw new AppOwnerRefusal("checking");
}

async function serviceInventory(target: Target, refresh: boolean, expected?: Generation, signal?: AbortSignal): Promise<{ result: ServiceAppResult; generation: Generation }> {
  const current = await route(target);
  if (current.management !== "service") throw new AppOwnerRefusal(current.management === "local" ? "checking" : current.management, current.serviceOwner);
  try {
    if (expected && (current.generation.pid !== expected.pid || current.generation.start !== expected.start || current.generation.receiptKey !== expected.receiptKey))
      throw new AppOwnerRefusal("checking");
    const result = await exchange(target, current, { op: "agent-apps", ...(refresh ? { refresh: true } : {}) }, () => {}, signal);
    assertGeneration(target, current.generation);
    return { result, generation: current.generation };
  } finally { current.socket.destroy(); }
}

async function pickup(target: Target, inventory: Awaited<ReturnType<typeof serviceInventory>>, report: Progress): Promise<AgentAppResult["serviceRefresh"]> {
  const { result, generation } = inventory;
  if (result.serviceRefreshNeeded !== true) return undefined;
  try {
    const { path } = await discoverDesktopApplicationPath();
    const { refreshServiceForApplication } = await import("./setup.js");
    report("Refreshing the background service to pick up agent apps.");
    const refreshed = await refreshServiceForApplication({ ...target, daemonHome: target.home, report: () => {} }, result.serviceAppDirs ?? [], {
      path: process.platform === "win32" ? path : serviceApplicationPath(path),
      assertOwner: () => assertGeneration(target, generation),
    });
    if (refreshed && (await serviceInventory(target, true)).result.serviceRefreshNeeded !== true) return { state: "refreshed" };
  } catch (error) {
    if (isCommandFailure(error) && error.native?.code === "SEATS_ACTIVE") return { state: "pending", reason: "agents-running" };
    if (error instanceof AppOwnerRefusal && error.serviceOwner) throw error;
  }
  return { state: "pending", reason: "unconfirmed" };
}

/** What this process finds, for a service that can't give the list, and why it can't. */
const listHere = async (management: AppManagement, serviceOwner?: ServiceOwner, signal?: AbortSignal): Promise<AgentAppResult> =>
  ({ apps: await unlessStopped(agentApps(), signal), management, ...(serviceOwner ? { serviceOwner } : {}) });

async function listApps(target: Target, req: Extract<AgentAppRequest, { op: "agent-apps" }>, progress: Progress, signal?: AbortSignal): Promise<AgentAppResult> {
  const current = await route(target);
  if (current.management !== "service") return listHere(current.management, current.serviceOwner, signal);
  const shown = publicResult(await exchange(target, current, { op: "agent-apps" }, progress, signal), otherVersion(target, current));
  return req.refresh ? { ...shown, serviceRefresh: await hostsLook(target) } : shown;
}

/** The first release whose agent hosts read the account's search path themselves, at every start and every look. */
const HOSTS_LOOK_SINCE = "0.207.0";

/** What a window of an earlier version waits for after an install or its Check again. The service restarted for that, and nothing restarts any
 *  more: the word is true as long as every agent host that runs finds new apps itself. One from before that can go on with its agents after
 *  an update. */
async function hostsLook(target: Target): Promise<NonNullable<AgentAppResult["serviceRefresh"]>> {
  const status = await queryDaemon({ ...target, timeoutMs: 3000 }).catch(() => undefined);
  if (!status?.ok) return { state: "pending", reason: "unconfirmed" };
  const { version, managers } = status.result;
  // One without a version of its own is started from the service's own files.
  const look = managers?.every(({ pid, managerVersion = version }) => pid === undefined || (compareVersions(managerVersion, HOSTS_LOOK_SINCE) ?? -1) >= 0);
  return look ? { state: "refreshed" } : { state: "pending", reason: "unconfirmed" };
}

/** Restart the service where its own search path lacks a new app. No agent needs that, and only Repair asks for it. */
export async function pickUpAgentApps(target: Target, progress: Progress): Promise<AgentAppResult> {
  const current = await route(target);
  if (current.management !== "service") return listHere(current.management, current.serviceOwner);
  try {
    const result = await exchange(target, current, { op: "agent-apps", refresh: true }, progress), shown = publicResult(result, otherVersion(target, current));
    if (result.serviceRefreshNeeded !== true) return { ...shown, serviceRefresh: { state: "refreshed" } };
    // Take the lock only if a verified daemon actually reports a pickup is needed, and never wait for another change.
    let picked: Pick<AgentAppResult, "serviceRefresh">;
    try { picked = await withServiceChange(target.paths, () => pickUpApps(target, progress, current.generation), { waitMs: 0 }); }
    catch (error) {
      if (error instanceof AppOwnerRefusal && error.serviceOwner) throw error;
      picked = { serviceRefresh: { state: "pending", reason: "unconfirmed" } };
    }
    return { ...shown, serviceRefresh: picked.serviceRefresh ?? { state: "refreshed" } };
  } catch (error) {
    if (error instanceof AppOwnerRefusal) return listHere(error.management, error.serviceOwner);
    throw error;
  }
}

/** The pickup itself, under the service-change lock. The restart would end another app change that the service runs, so while one runs this
 *  only says that the pickup is still to do. */
async function pickUpApps(target: Target, progress: Progress, expected: Generation): Promise<Pick<AgentAppResult, "serviceRefresh">> {
  const inventory = await serviceInventory(target, true, expected);
  if (inventory.result.serviceRefreshNeeded !== true) return {};
  if (appChangeRunning(target.paths)) return { serviceRefresh: { state: "pending", reason: "apps-changing" } };
  const serviceRefresh = await pickup(target, inventory, progress);
  return serviceRefresh ? { serviceRefresh } : {};
}

/** Install in this process, whatever state the service is in: agent hosts find the app themselves. Another copy that runs the service is
 *  named, since its spaces may look elsewhere. */
async function installApp(target: Target, req: Extract<AgentAppRequest, { op: "agent-app-install" }>, progress: Progress, signal?: AbortSignal): Promise<AgentAppResult> {
  const result = await changeHere(target, req, progress, signal), current = await route(target);
  if (current.management === "service") current.socket.destroy();
  else if (current.serviceOwner) return { ...result, serviceOwner: current.serviceOwner };
  return result;
}

/** Change one app in this process. */
async function changeHere(target: Target, req: Exclude<AgentAppRequest, { op: "agent-apps" }>, progress: Progress, signal?: AbortSignal): Promise<AgentAppResult> {
  return await withAppChange(target.paths, req.name, async () => publicResult(await agentAppRequest(req, "local", progress, { paths: target.paths, signal })), signal);
}

/** `signal` stops the request. The answer is a refusal with native code CANCELLED once its installer or sign-in has ended, the
 *  change's own result if that finished first, and OPERATION_UNKNOWN if neither could be seen. */
export async function desktopAppRequest(target: Target, req: AgentAppRequest, progress: Progress, signal?: AbortSignal): Promise<AgentAppResult> {
  if (req.op === "agent-apps") {
    try { return await listApps(target, req, progress, signal); }
    catch (error) {
      if (error instanceof AppOwnerRefusal) return listHere(error.management, error.serviceOwner, signal);
      throw error;
    }
  }
  if (req.op === "agent-app-install") return installApp(target, req, progress, signal);
  // A look at a sign-out changes nothing, so it waits for no change and holds none up.
  if (req.op === "agent-app-sign-out" && "check" in req) return changeApp(target, req, progress, signal);
  return withAppRequest(target.paths, req.name, () => changeApp(target, req, progress, signal), signal);
}

async function changeApp(target: Target, req: Exclude<AgentAppRequest, { op: "agent-apps" | "agent-app-install" }>, progress: Progress, signal?: AbortSignal): Promise<AgentAppResult> {
  const selected = await route(target);
  // A verified service runs the change and takes the app's lock itself. Its request is never sent again after a lost reply.
  // A service that did not take the request changed nothing, and in every other state of the service there is none to ask.
  if (selected.management === "service") {
    try {
      if (req.op === "agent-app-remove" && otherVersion(target, selected))
        throw new AppOwnerRefusal((compareVersions(selected.protocolVersion, target.version) ?? 0) < 0 ? "older-service" : "version-conflict");
      if (req.op === "agent-app-update" || req.op === "agent-app-remove") assertGeneration(target, selected.generation);
      else await serviceInventory(target, false, selected.generation, signal);
      return publicResult(await exchange(target, selected, req, progress, signal), otherVersion(target, selected));
    } catch (error) {
      if (!(error instanceof AppOwnerRefusal) || req.op === "agent-app-sign-out" || req.op === "agent-app-remove" || req.op === "agent-app-sign-in" && req.elsewhere) throw error;
    } finally { selected.socket.destroy(); }
  }
  // Whether the one agent that has a sign-in of its own still runs can be told beside that sign-in.
  if (req.op === "agent-app-sign-out" && "own" in req && selected.management === "local") return changeHere(target, req, progress, signal);
  // Agents can go on without the service, and only the service can say which ones use the app.
  if (req.op === "agent-app-sign-out" || req.op === "agent-app-remove") {
    if (selected.management !== "service" && selected.management !== "local") throw new AppOwnerRefusal(selected.management, selected.serviceOwner);
    throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", "Start the background service so Cotal can check the affected agents.");
  }
  return changeHere(target, req, progress, signal);
}

/** Cancel a change the service runs by the attempt it named. The answer is the service's own, and only a cancel the service answers
 *  `cancelled` reads as one. A service that does not know the op answers UNKNOWN_OP, which passes through as it is. */
export async function cancelServiceChange(target: Target, attempt: string): Promise<CancelResult> {
  const current = await route(target);
  if (current.management === "local") throw new CommandFailure("refused", "UNSUPPORTED", "The background service is not running this sign-in.");
  if (current.management !== "service") throw new AppOwnerRefusal(current.management, current.serviceOwner);
  return await sendCancel(current, attempt);
}

/** Stop a change over a second connection to the same service process, which `route` has verified. The installation is not checked
 *  again: that takes several seconds on Windows, and the person waits for the stop. */
async function stopChange(target: Target, { generation, protocolVersion }: ServiceRoute, attempt: string): Promise<CancelResult> {
  const socket = await openVerified({ ...target, timeoutMs: 3000 });
  const owner = readLifetimeRecord(target.paths.lock);
  if (owner?.pid !== generation.pid || owner.start !== generation.start) {
    socket.destroy();
    throw new AppOwnerRefusal("checking");
  }
  return await sendCancel({ socket, protocolVersion }, attempt);
}

function sendCancel({ socket, protocolVersion }: Pick<ServiceRoute, "socket" | "protocolVersion">, attempt: string): Promise<CancelResult> {
  return new Promise<CancelResult>((resolve, reject) => {
    const id = randomUUID();
    const finish = (error?: Error, result?: CancelResult) => {
      clearTimeout(timeout);
      socket.destroy();
      if (error) reject(error); else resolve(result!);
    };
    const lost = () => finish(new CommandFailure("unknown", "OPERATION_UNKNOWN", "The background service did not confirm the cancel."));
    const timeout = setTimeout(lost, 90_000);
    let pending = "";
    socket.setEncoding("utf8").on("data", (chunk: string) => {
      pending += chunk;
      const eol = pending.indexOf("\n");
      if (eol < 0) { if (Buffer.byteLength(pending) >= MAX_LINE_BYTES) lost(); return; }
      let frame: DaemonResponse;
      try { frame = JSON.parse(pending.slice(0, eol)) as DaemonResponse; } catch { return lost(); }
      if (!frame || frame.v !== DAEMON_PROTOCOL_VERSION || frame.id !== id) return lost();
      if (frame.ok === false) {
        if (typeof frame.error?.code !== "string") return lost();
        return finish(new CommandFailure("refused", frame.error.code === "UNKNOWN_OP" ? "UNSUPPORTED" : "LIFECYCLE_BLOCKED", typeof frame.error.message === "string" ? frame.error.message : frame.error.code,
          { native: { code: frame.error.code } }));
      }
      if ("event" in frame || !frame.result || typeof frame.result !== "object") return lost();
      const result = frame.result as CancelResult;
      if (!["cancelled", "completed", "not-found"].includes(result.outcome) || result.attempt !== attempt) return lost();
      finish(undefined, { outcome: result.outcome, attempt });
    });
    socket.once("error", lost);
    socket.once("end", lost);
    socket.once("close", lost);
    socket.write(encode({ v: DAEMON_PROTOCOL_VERSION, id, op: "agent-app-sign-in-cancel", appVersion: protocolVersion, attempt }));
  });
}
