/**
 * What the background service is running, plus Restart and Remove, for the desktop app.
 * A result names the verified runtime entry. Restart and Remove ask even when no agents are
 * running. The plain remove, with no confirmation, remains
 * the uninstaller. Restart holds one lock and does not record a stop the person did not make.
 */
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { acquireLockAsync, inspectLock } from "@cotal-ai/core";
import { submitSystemdUnitRegistration } from "@cotal-ai/cli/service-systemd";
import { CommandFailure, findMesh, isCommandFailure } from "@cotal-ai/workspace";
import { tryServiceAdmission, withAppMutation } from "./agent-app-admission.js";
import { openVerified, queryDaemon, readLine, type QueryOptions } from "./client.js";
import { DAEMON_PROTOCOL_VERSION, daemonUserServiceEnv, EndpointRefusal, type DaemonPaths } from "./endpoint.js";
import { encode, type DaemonResponse } from "./protocol.js";
import { applyUninstall, clearPersonStop, installationOwner, installedDaemonIdentity, preflightInstalledDaemon, recordedUnit, restartWindowsInstalled } from "./install.js";
import { heldAgentsOfStoppedService, heldNeedsConfirmation } from "./held-display.js";
import type { HeldAgents } from "./held-agents.js";
import { offlineHostedAgents } from "./manager-unit-offline.js";
import { nativeRun } from "./install-native-run.js";
import { pendingServiceRemoval } from "./install-removal.js";

export interface ServiceLine {
  readonly id: string;
  readonly label: string;
  readonly kind: "agent" | "host";
}

export interface ServicePortrait {
  readonly availability: "running" | "stopped" | "absent" | "unknown";
  readonly version: string | null;
  readonly location?: string;
  readonly kind: "app" | "cli" | null;
  readonly own: boolean;
  /** False when the installation could not be read. `own` is then not a claim. */
  readonly identityKnown: boolean;
  readonly agents: readonly string[] | null;
  readonly lines: readonly ServiceLine[] | null;
  /** Another live process holds the repair lock. The installation was not read. */
  readonly busy?: boolean;
  /** Display only, on a stopped service: how many agents a custodian still holds, or that it could not tell. Never part of `agents`, `lines` or a confirmation. */
  readonly heldAgents?: HeldAgents;
}

type Peer = Pick<QueryOptions, "peerUid" | "peerPid">;
type Confirmed = { readonly confirm?: boolean; readonly agents?: readonly string[] };
type HoldAction = { verb: "restart" | "remove" | "stop"; runningVersion: string | null };
type StatusBody = {
  readonly version?: unknown;
  readonly managers?: readonly { readonly state?: unknown; readonly space?: unknown }[];
  readonly agents?: readonly { readonly space?: unknown; readonly state?: unknown; readonly agents?: readonly { readonly name?: unknown; readonly state?: unknown; readonly lifecycleUid?: unknown }[] }[];
};
type Listed = { state: "needs-confirm"; agents: readonly string[]; lines: readonly ServiceLine[] };
type Identity = { same: boolean; installedEntry: string };

const ABSENT: ServicePortrait = { availability: "absent", version: null, kind: null, own: false, identityKnown: true, agents: [], lines: [] };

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

function token(value: string): string {
  return /^[A-Za-z0-9_.-]{1,200}$/.test(value) ? value : createHash("sha256").update(value).digest("hex").slice(0, 32);
}

/** A stable id for matching. The window shows `label` and confirms with `id`, so two hosts with one name cannot swap. */
function lineId(kind: "agent" | "host", space: string, name = ""): string {
  return kind === "host" ? `host:${token(space)}` : `agent:${token(space)}:${token(name)}`;
}

function uniqueLines(lines: ServiceLine[]): ServiceLine[] {
  const seen = new Set<string>();
  return lines.map(line => {
    let id = line.id;
    let n = 2;
    while (seen.has(id)) id = `${line.id}#${n++}`;
    seen.add(id);
    return id === line.id ? line : { ...line, id };
  });
}

/** Stop and the service screen name a starting agent host, and each running agent with its space. */
function listedAgents(status: StatusBody): ServiceLine[] | null {
  const lines: ServiceLine[] = [];
  for (const manager of status.managers ?? []) {
    if (manager.state !== "starting" || typeof manager.space !== "string" || !manager.space) continue;
    const title = recordedSpaceName(manager.space) ?? manager.space;
    lines.push({ id: lineId("host", manager.space), label: `${title}'s agent host`, kind: "host" });
  }
  for (const inventory of status.agents ?? []) {
    if (inventory.state !== "read" || !Array.isArray(inventory.agents)) return null;
    const space = typeof inventory.space === "string" && inventory.space ? inventory.space : undefined;
    const title = space ? recordedSpaceName(space) ?? space : undefined;
    for (const agent of inventory.agents) {
      if (agent.state !== "running" || typeof agent.name !== "string" || !agent.name) continue;
      const mark = typeof agent.lifecycleUid === "string" && agent.lifecycleUid ? agent.lifecycleUid : agent.name;
      lines.push({ id: lineId("agent", space ?? "unknown", mark), label: title ? `${agent.name} in ${title}` : agent.name, kind: "agent" });
    }
  }
  return uniqueLines(lines);
}

export async function runningAgentNames(paths: DaemonPaths, opts: Peer, home?: string): Promise<{ lines: ServiceLine[]; runningVersion: string | null } | undefined> {
  try {
    const reply = await queryDaemon({ paths, peerUid: opts.peerUid, peerPid: opts.peerPid });
    if (!reply.ok) return undefined;
    const names = listedAgents(reply.result);
    return names === null ? undefined : { lines: names, runningVersion: versionOf(reply.result.version) };
  } catch (error) {
    if (error instanceof EndpointRefusal && ["NOT_RUNNING", "PEER_NOT_LOCK_OWNER"].includes(error.code)) {
      try {
        const lines = listedAgents({ agents: await offlineHostedAgents(paths, home) });
        return lines === null ? undefined : { lines, runningVersion: null };
      }
      catch { return undefined; }
    }
    return undefined;
  }
}

/** Hold the replying daemon and its Managers through the native action. An old daemon that
 * cannot hold admission cannot authorize a window operation. */
export async function holdServiceAgents(paths: DaemonPaths, opts: Peer, home?: string, action?: HoldAction): Promise<{ lines: ServiceLine[]; running: boolean; release(): void }> {
  const release = tryServiceAdmission(paths);
  if (!release) throw serviceBusy();
  try { return await readHeldServiceAgents(paths, opts, home, release, action); }
  catch (error) { release(); throw error; }
}

async function readHeldServiceAgents(paths: DaemonPaths, opts: Peer, home: string | undefined, release: () => void, action?: HoldAction) {
  let socket: Awaited<ReturnType<typeof openVerified>>;
  try { socket = await openVerified({ paths, ...opts }); }
  catch (error) {
    if (error instanceof EndpointRefusal && error.code === "NOT_RUNNING") {
      const lines = listedAgents({ agents: await offlineHostedAgents(paths, home) });
      if (lines === null) throw serviceBusy();
      return { lines, running: false, release };
    }
    throw error;
  }
  try {
    const id = randomUUID();
    socket.write(encode({ v: DAEMON_PROTOCOL_VERSION, id, op: "service-hold-admission" }));
    const response = JSON.parse(await readLine(socket, 30_000)) as DaemonResponse;
    socket.on("error", () => {});
    if (response.v !== DAEMON_PROTOCOL_VERSION || response.id !== id) throw serviceBusy();
    if (action && response.ok === false && response.error?.code === "UNKNOWN_OP") {
      const version = action.runningVersion ? ` (${action.runningVersion})` : "";
      const restriction = action.verb === "stop" ? "stop" : `${action.verb} without stopping its agents`;
      throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", `The background service is on an older version${version} that this app can't ${restriction}. Nothing was changed, and its agents keep running.`, { native: { code: "RESTART_ADMISSION_UNSUPPORTED" } });
    }
    if (!response.ok || !("result" in response) || !("agents" in response.result) || !Array.isArray(response.result.agents)) throw serviceBusy();
    const lines = listedAgents(response.result as StatusBody);
    if (lines === null) throw serviceBusy();
    return { lines, running: true, release: () => { socket.destroy(); release(); } };
  } catch (error) {
    socket.destroy();
    if (error instanceof CommandFailure && error.native?.code === "RESTART_ADMISSION_UNSUPPORTED") throw error;
    throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", "Cotal couldn't check which agents would stop, so the background service wasn't changed.", { native: { code: "AGENTS_UNREADABLE" }, cause: error });
  }
}

function sameIds(live: readonly ServiceLine[], expected: readonly string[]): boolean {
  return live.length === expected.length && live.every((line, index) => line.id === expected[index]);
}

function listed(lines: readonly ServiceLine[]): Listed {
  return { state: "needs-confirm", agents: lines.map(line => line.label), lines: [...lines] };
}

function unread(verb: "restarted" | "removed"): CommandFailure {
  return new CommandFailure("refused", "TARGET_UNAVAILABLE", `The running agents could not be read, so the background service was not ${verb}.`, { native: { code: "AGENTS_UNREADABLE" } });
}

function identityUnread(): CommandFailure {
  return new CommandFailure("refused", "TARGET_UNAVAILABLE", "We couldn't tell what set it up.", { native: { code: "IDENTITY_UNREADABLE" } });
}

function serviceBusy(): CommandFailure {
  return new CommandFailure("refused", "LIFECYCLE_BLOCKED", "The background service is busy.", { native: { code: "LIFECYCLE_BLOCKED" } });
}

function repairLockHeld(paths: Pick<DaemonPaths, "state">): boolean {
  if (process.platform !== "darwin" && process.platform !== "linux") return false;
  const held = inspectLock(join(paths.state, "service-repair.lock"));
  return held.state === "active" && held.owner.pid !== process.pid;
}

function keptRestart(): CommandFailure {
  return new CommandFailure("refused", "CONFLICT", "Another copy of Cotal runs the background service, so it was not restarted.", { native: { code: "SERVICE_KEPT" } });
}

function claimedIdentity(paths: DaemonPaths, home: string | undefined): "absent" | "unread" | "busy" | Identity {
  try { return installedDaemonIdentity(paths, home); }
  catch (error) {
    if (error instanceof CommandFailure && error.code === "TARGET_NOT_FOUND") return "absent";
    if (error instanceof CommandFailure && error.code === "CONFLICT" && repairLockHeld(paths)) return "busy";
    return "unread";
  }
}

function portraitOf(identity: Identity, availability: ServicePortrait["availability"], version: string | null, lines: ServiceLine[] | null): ServicePortrait {
  const kind = installationOwner(identity.installedEntry).kind;
  return { availability, version, location: identity.installedEntry, kind, own: identity.same, identityKnown: true, agents: lines?.map(line => line.label) ?? null, lines };
}

/** The version, runtime location, availability, and agents of the recorded installation. */
async function readServicePortrait(paths: DaemonPaths, home: string | undefined, opts: Peer): Promise<{ portrait: ServicePortrait; runningVersion: string | null }> {
  const identity = claimedIdentity(paths, home);
  if (identity === "absent") return { portrait: ABSENT, runningVersion: null };
  if (identity === "busy" || identity === "unread") return {
    portrait: { availability: "unknown", version: null, kind: null, own: false, identityKnown: false, agents: null, lines: null, ...(identity === "busy" ? { busy: true } : {}) },
    runningVersion: null,
  };
  const installed = packageVersion(identity.installedEntry);
  try {
    const reply = await queryDaemon({ paths, peerUid: opts.peerUid, peerPid: opts.peerPid });
    if (!reply.ok) return { portrait: portraitOf(identity, "unknown", installed, null), runningVersion: null };
    const lines = listedAgents(reply.result);
    const runningVersion = versionOf(reply.result.version);
    return { portrait: portraitOf(identity, "running", runningVersion ?? installed, lines), runningVersion };
  } catch (error) {
    if (error instanceof EndpointRefusal && ["NOT_RUNNING", "PEER_NOT_LOCK_OWNER"].includes(error.code)) {
      const lines = (await runningAgentNames(paths, opts, home))?.lines;
      return { portrait: portraitOf(identity, lines === undefined ? "unknown" : "stopped", installed, lines ?? null), runningVersion: null };
    }
    return { portrait: portraitOf(identity, "unknown", installed, null), runningVersion: null };
  }
}

function linuxFileState(unit: string): "on" | "off" | "unread" {
  const read = nativeRun("systemctl", ["--user", "--no-ask-password", "--no-pager", "show", unit, "--property=UnitFileState", "--value"], daemonUserServiceEnv());
  if (read.status !== 0) return "unread";
  const state = read.stdout.trim();
  return state === "enabled" || state === "static" ? "on" : state === "disabled" ? "off" : "unread";
}

/** Turn automatic start on before a restart, so a crash cannot leave it off. */
function linuxAutomatic(unit: string): "on" | "off" | "unread" {
  const state = linuxFileState(unit);
  if (state !== "off") return state;
  try { submitSystemdUnitRegistration("enable", unit, daemonUserServiceEnv()); }
  catch { return "off"; }
  return linuxFileState(unit);
}

function automaticNow(paths: DaemonPaths, home: string | undefined): "on" | "off" | "unread" {
  try {
    const recorded = recordedUnit(paths, home);
    if (process.platform === "linux" && !recorded.service) return linuxFileState(recorded.plan.unit);
    if (!recorded.service?.isEnabled) return "unread";
    return recorded.service.isEnabled(recorded.receipt) ? "on" : "off";
  } catch { return "unread"; }
}

function restartFailure(message: string, code: "RESTART_FAILED" | "RESTART_STOPPED", cause?: unknown): CommandFailure {
  return new CommandFailure("unknown", "OPERATION_UNKNOWN", message, { native: { code }, cause });
}

function systemdSeconds(unitPath: string, key: string, fallback: number): number {
  try {
    const match = new RegExp(`^${key}=(\\d+)s?$`, "m").exec(readFileSync(unitPath, "utf8"));
    const seconds = match ? Number(match[1]) : fallback;
    return Number.isSafeInteger(seconds) && seconds >= 1 && seconds <= 600 ? seconds : fallback;
  } catch {
    return fallback;
  }
}

const settlingUnits = new WeakMap<CommandFailure, string>();

const RESTART_LOCK_HOLDER = `
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const lockPath = process.env.COTAL_RESTART_LOCK;
const unit = process.env.COTAL_RESTART_UNIT;
function startToken(pid) {
  if (process.platform !== "linux") return undefined;
  try {
    const stat = fs.readFileSync("/proc/" + pid + "/stat", "utf8");
    const after = stat.lastIndexOf(") ");
    if (after < 0 || stat.slice(0, stat.indexOf(" ")) !== String(pid)) return undefined;
    return stat.slice(after + 2).trim().split(/\\s+/)[19];
  } catch { return undefined; }
}
const nonce = randomBytes(16).toString("hex");
const owner = { pid: process.pid, nonce, ts: Date.now(), label: "service-restart" };
const start = startToken(process.pid);
if (start !== undefined) owner.start = start;
const tmp = lockPath + "." + randomBytes(8).toString("hex") + ".tmp";
fs.writeFileSync(tmp, JSON.stringify(owner) + "\\n", { mode: 0o600 });
try { fs.renameSync(tmp, lockPath); }
catch (error) { try { fs.unlinkSync(tmp); } catch { /* the rename already moved it */ } throw error; }
fs.writeSync(1, "HELD\\n");
const deadline = Date.now() + 160000;
while (Date.now() < deadline) {
  const result = spawnSync("systemctl", ["--user", "--no-ask-password", "--no-pager", "show", unit, "--property=ActiveState", "--value"], { encoding: "utf8", timeout: 10000, windowsHide: true });
  const state = String(result.stdout || "").trim();
  if (state !== "activating" && state !== "deactivating") break;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
}
try {
  const current = JSON.parse(fs.readFileSync(lockPath, "utf8"));
  if (current.nonce === nonce) fs.unlinkSync(lockPath);
} catch { /* a newer holder owns the lock */ }
`;

function stillRestarting(unit: string, cause: unknown): CommandFailure {
  const error = new CommandFailure("refused", "LIFECYCLE_BLOCKED", "The background service is still restarting.", { native: { code: "LIFECYCLE_BLOCKED" }, cause });
  settlingUnits.set(error, unit);
  return error;
}

/** The repair lock stays with a live process until systemd leaves activating or deactivating. */
function holdRestartLock(lockPath: string, unit: string): Promise<boolean> {
  const child = spawn(process.execPath, ["-e", RESTART_LOCK_HOLDER], {
    detached: true,
    windowsHide: true,
    stdio: ["ignore", "pipe", "ignore"],
    env: { ...daemonUserServiceEnv(), COTAL_RESTART_LOCK: lockPath, COTAL_RESTART_UNIT: unit },
  });
  return new Promise((resolve) => {
    let done = false;
    let text = "";
    const finish = (held: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (held) {
        child.stdout?.removeAllListeners();
        child.stdout?.destroy();
        child.removeAllListeners();
        child.unref();
      } else {
        try { child.kill(); } catch { /* already gone */ }
      }
      resolve(held);
    };
    child.stdout?.on("data", (chunk: Buffer) => {
      text += String(chunk);
      if (text.includes("HELD")) finish(true);
    });
    child.once("error", () => finish(false));
    child.once("exit", () => finish(text.includes("HELD")));
    const timer = setTimeout(() => finish(false), 5000);
    timer.unref();
  });
}

/** Wait for the unit's own stop and start. A restart still running is not a failed restart. */
function restartSystemd(unit: string, unitPath: string): void {
  const boundMs = (systemdSeconds(unitPath, "TimeoutStopSec", 90) + systemdSeconds(unitPath, "TimeoutStartSec", 60) + 5) * 1000;
  try {
    const result = nativeRun("systemctl", ["--user", "--no-ask-password", "--no-pager", "restart", unit], daemonUserServiceEnv(), boundMs);
    if (result.status !== 0) throw new Error("restart-unconfirmed");
  } catch (error) {
    if (isCommandFailure(error) && error.native?.code === "ETIMEDOUT") throw stillRestarting(unit, error);
    throw error;
  }
}

/** Restart the recorded service under the lock already held by the desktop operation. */
async function restartNative(paths: DaemonPaths, home: string | undefined, running: boolean): Promise<string> {
  if (process.platform === "win32") {
    const restarted = await restartWindowsInstalled(paths, home, undefined, undefined, !running, true);
    clearPersonStop(paths);
    return restarted.unit;
  }
  const recorded = recordedUnit(paths, home);
  if (!recorded.service && process.platform === "linux") {
    const automatic = linuxAutomatic(recorded.plan.unit);
    if (automatic === "off") throw restartFailure("The background service could not be restarted. Automatic start is off.", "RESTART_STOPPED");
    if (automatic === "unread") throw restartFailure("The background service could not be restarted.", "RESTART_FAILED");
    restartSystemd(recorded.plan.unit, recorded.plan.unitPath);
    const after = linuxFileState(recorded.plan.unit);
    if (after === "off") throw restartFailure("The background service could not be restarted. Automatic start is off.", "RESTART_STOPPED");
    if (after !== "on") throw restartFailure("The background service could not be restarted.", "RESTART_FAILED");
    clearPersonStop(paths);
    return recorded.plan.unit;
  }
  if (!recorded.service) throw restartFailure("The background service could not be restarted.", "RESTART_FAILED");
  if (running) recorded.service.restart(recorded.receipt, false);
  else recorded.service.start(recorded.receipt, true);
  if (recorded.service.isEnabled) {
    let enabled = false;
    try { enabled = recorded.service.isEnabled(recorded.receipt); }
    catch (error) { throw restartFailure("The background service restarted, but automatic start could not be read.", "RESTART_FAILED", error); }
    if (!enabled) throw restartFailure("The background service could not be restarted. Automatic start is off.", "RESTART_STOPPED");
  }
  clearPersonStop(paths);
  return recorded.plan.unit;
}

async function withServiceLock<T>(paths: DaemonPaths, run: () => Promise<T>): Promise<T> {
  const lockPath = join(paths.state, "service-repair.lock");
  const lock = await acquireLockAsync(lockPath);
  let handed = false;
  try {
    return await run();
  } catch (error) {
    const unit = typeof error === "object" && error !== null ? settlingUnits.get(error as CommandFailure) : undefined;
    if (unit) {
      try { handed = await holdRestartLock(lockPath, unit); }
      catch { handed = false; }
    }
    throw error;
  } finally {
    if (!handed) lock.release();
  }
}

/** Stop the recorded service and start it again. A running list is named first and is not restarted until those same ids are confirmed. */
export async function restartDesktopService(req: Confirmed, paths: DaemonPaths, home: string | undefined, opts: Peer): Promise<Listed | { state: "restarted"; unit: string }> {
  const { portrait, runningVersion } = await readServicePortrait(paths, home, opts);
  if (portrait.busy) throw serviceBusy();
  if (portrait.availability === "absent") throw new CommandFailure("refused", "TARGET_NOT_FOUND", "No background service is set up.", { native: { code: "SERVICE_ABSENT" } });
  if (!portrait.identityKnown) throw identityUnread();
  if (!portrait.own) throw keptRestart();
  if (portrait.availability === "unknown" || portrait.lines === null) throw unread("restarted");
  const lines = portrait.lines;
  if (req.confirm !== true || !sameIds(lines, req.agents ?? [])) return listed(lines);
  return withAppMutation(paths, () => withServiceLock(paths, () => restartLocked(paths, home, opts, req.agents ?? [], runningVersion)));
}

async function restartLocked(paths: DaemonPaths, home: string | undefined, opts: Peer, expected: readonly string[], runningVersion: string | null): Promise<Listed | { state: "restarted"; unit: string }> {
  const held = await holdServiceAgents(paths, opts, home, { verb: "restart", runningVersion });
  try {
    if (!sameIds(held.lines, expected)) return listed(held.lines);
    return await restartChecked(paths, home, held.running);
  } finally { held.release(); }
}

async function restartChecked(paths: DaemonPaths, home: string | undefined, running: boolean): Promise<{ state: "restarted"; unit: string }> {
  const identity = claimedIdentity(paths, home);
  if (identity === "busy") throw serviceBusy();
  if (identity === "absent") throw new CommandFailure("refused", "TARGET_NOT_FOUND", "No background service is set up.", { native: { code: "SERVICE_ABSENT" } });
  if (identity === "unread") throw identityUnread();
  if (!identity.same) throw keptRestart();
  try {
    return { state: "restarted", unit: await restartNative(paths, home, running) };
  } catch (error) {
    if (error instanceof CommandFailure && (error.code === "LIFECYCLE_BLOCKED" || error.native?.code === "LIFECYCLE_BLOCKED" || error.native?.code === "RESTART_FAILED" || error.native?.code === "RESTART_STOPPED")) throw error;
    const automatic = automaticNow(paths, home);
    if (automatic === "off") throw restartFailure("The background service could not be restarted. Automatic start is off.", "RESTART_STOPPED", error);
    if (automatic !== "on") throw restartFailure("The background service could not be restarted.", "RESTART_FAILED", error);
    throw restartFailure("The background service could not be restarted. Automatic start is still on.", "RESTART_FAILED", error);
  }
}

/** Compatibility entry for installers. The window request validator requires confirmation. */
async function removeForInstaller(paths: DaemonPaths, home: string | undefined): Promise<{ state: "absent" | "kept" | "removed"; unit?: string; installed?: string }> {
  return withAppMutation(paths, async () => {
    if (!preflightInstalledDaemon(paths, home)) return { state: "absent" };
    const identity = installedDaemonIdentity(paths, home);
    if (!identity.same) return { state: "kept", installed: identity.installed };
    const removed = await applyUninstall(paths, home);
    return { state: removed.state, unit: removed.unit };
  });
}

/** Remove this installation's service after the window has shown what stops and what stays. */
async function removeDesktopService(agents: readonly string[], paths: DaemonPaths, home: string | undefined, opts: Peer): Promise<{ state: "absent" | "kept" | "removed" | "needs-confirm"; unit?: string; agents?: readonly string[]; lines?: readonly ServiceLine[] }> {
  const { portrait, runningVersion } = await readServicePortrait(paths, home, opts);
  if (portrait.busy) throw serviceBusy();
  if (portrait.availability === "absent") return { state: "absent" };
  if (!portrait.identityKnown) throw identityUnread();
  if (!portrait.own) return { state: "kept" };
  if (portrait.availability === "unknown" || portrait.lines === null) throw unread("removed");
  if (!sameIds(portrait.lines, agents)) return listed(portrait.lines);
  return withAppMutation(paths, () => withServiceLock(paths, async () => {
    const held = await holdServiceAgents(paths, opts, home, { verb: "remove", runningVersion });
    try {
      if (!sameIds(held.lines, agents)) return listed(held.lines);
      return await removeChecked(paths, home, opts);
    } finally { held.release(); }
  }));
}

async function removeChecked(paths: DaemonPaths, home: string | undefined, opts: Peer) {
  const identity = claimedIdentity(paths, home);
  if (identity === "busy") throw serviceBusy();
  if (identity === "absent") return { state: "absent" as const };
  if (identity === "unread") throw identityUnread();
  if (!identity.same) return { state: "kept" as const };
  try {
    const removed = await applyUninstall(paths, home, true);
    return { state: removed.state, unit: removed.unit };
  } catch (error) {
    const { portrait: after } = await readServicePortrait(paths, home, opts);
    if (after.availability === "absent" && !pendingServiceRemoval(paths)) return { state: "removed" as const };
    throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "The background service could not be removed.", { native: { code: "REMOVE_FAILED" }, cause: error });
  }
}

export async function manageDesktopService(req: { readonly op: "service" } | ({ readonly op: "restart" | "remove-service" } & Confirmed), paths: DaemonPaths, home: string | undefined, opts: Peer): Promise<ServicePortrait | { state: string; unit?: string; agents?: readonly string[]; lines?: readonly ServiceLine[] }> {
  if (req.op === "service") {
    const { portrait } = await readServicePortrait(paths, home, opts);
    return portrait.availability === "stopped" ? { ...portrait, heldAgents: await heldAgentsOfStoppedService(home) } : portrait;
  }
  if (req.op === "restart") return restartDesktopService(req, paths, home, opts);
  if (req.confirm !== true && (process.platform === "linux" || process.platform === "darwin")) {
    const identity = claimedIdentity(paths, home);
    if (typeof identity !== "string" && identity.same) {
      const lines = (await runningAgentNames(paths, opts, home))?.lines;
      if (lines === undefined) throw unread("removed");
      if (lines.length) return listed(lines);
      // A held seat, or a held state that could not be read, is not a managed agent, so the confirmation lists nothing and only the asking changes.
      const { portrait } = await readServicePortrait(paths, home, opts);
      if (portrait.availability === "stopped" && heldNeedsConfirmation(await heldAgentsOfStoppedService(home))) return listed(lines);
      return removeDesktopService([], paths, home, opts);
    }
  }
  return req.confirm === true && req.agents ? removeDesktopService(req.agents, paths, home, opts) : removeForInstaller(paths, home);
}
