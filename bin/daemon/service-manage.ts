/**
 * What the background service is running, plus Restart and Remove, for the desktop app.
 * A result names the verified runtime entry. Restart and Remove ask even when no agents are
 * running. The plain remove, with no confirmation, remains
 * the uninstaller. Restart holds one lock and does not record a stop the person did not make.
 */
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { acquireLockAsync } from "@cotal-ai/core";
import { submitSystemdUnitRegistration } from "@cotal-ai/cli/service-systemd";
import { CommandFailure, findMesh, isCommandFailure } from "@cotal-ai/workspace";
import { repairLockHeld, tryServiceAdmission, withServiceChange } from "./agent-app-admission.js";
import { observeLifetimeRecord } from "./lifetime.js";
import { daemonAnswers, daemonConnectionLost, openVerified, queryDaemon, readLine, type QueryOptions } from "./client.js";
import { DAEMON_PROTOCOL_VERSION, daemonUserServiceEnv, EndpointRefusal, type DaemonPaths } from "./endpoint.js";
import { encode, type DaemonResponse } from "./protocol.js";
import { applyUninstall, clearPersonStop, installationOwner, installedDaemon, installedDaemonIdentity, recordedUnit, restartWindowsInstalled, stopInstalled } from "./install.js";
import { installationRoot } from "./install-identity.js";
import { assertDesktopSetupComplete } from "./desktop-setup.js";
import { uninstallLeftover } from "./install-leftover.js";
import { heldAgentsForDisplay, heldNeedsConfirmation } from "./held-display.js";
import type { HeldAgents } from "./held-agents.js";
import { agentsOutsideService } from "./agents-outside-service.js";
import { offlineHostedAgents } from "./manager-unit-offline.js";
import { nativeRun } from "./install-native-run.js";
import { pendingServiceRemoval } from "./install-removal.js";

export interface ServiceLine {
  readonly id: string;
  readonly label: string;
  readonly kind: "agent" | "host";
  /** Known to go on while the service restarts. Absent when a restart ends the agent, or nothing proves that it doesn't. */
  readonly keepsRunning?: true;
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
  /** Display only: how many agents a custodian still holds, or that it could not tell. Never part of the confirmed agent ids. */
  readonly heldAgents?: HeldAgents;
}

type Peer = Pick<QueryOptions, "peerUid" | "peerPid">;
/** One run of the service, as its own status names it. */
export interface ServiceRun { readonly version: string; readonly pid: number; readonly startedAt: string }
/** `run` is the one that the person was asked about, or "none" where none answered then. A request without it is about whatever runs. */
type Confirmed = { readonly confirm?: boolean; readonly agents?: readonly string[]; readonly run?: ServiceRun | "none" };
type StatusBody = {
  readonly version?: unknown;
  readonly pid?: unknown;
  readonly startedAt?: unknown;
  readonly managers?: readonly { readonly state?: unknown; readonly space?: unknown }[];
  readonly agents?: readonly { readonly space?: unknown; readonly state?: unknown; readonly agents?: readonly { readonly name?: unknown; readonly state?: unknown; readonly lifecycleUid?: unknown }[] }[];
};
/** `unread` when the running agents could not be read, so the question says that instead of naming them. */
type Listed = { state: "needs-confirm"; agents: readonly string[]; lines: readonly ServiceLine[]; unread?: true };
type Identity = { same: boolean; installedEntry: string };

/** Nothing is recorded, so nobody was asked which agents run. A service that lost its record may still run some. */
const ABSENT: ServicePortrait = { availability: "absent", version: null, kind: null, own: false, identityKnown: true, agents: null, lines: null };

function versionOf(value: unknown): string | null {
  return typeof value === "string" && /^\d+\.\d+\.\d+$/.test(value) ? value : null;
}

function packageVersion(entry: string): string | null {
  try {
    const manifest = JSON.parse(readFileSync(join(installationRoot(entry), "package.json"), "utf8")) as { name?: unknown; version?: unknown };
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

/** Stop and the service screen name a starting agent host, and each running agent with its space. `outside` are the agents a restart leaves running.
 *  Null when the list is missing or incomplete: a service that is changing its worker answers without it, and its agents go on. */
function listedAgents(status: StatusBody, outside?: ReadonlySet<string>): ServiceLine[] | null {
  if (!status.agents) return null;
  const lines: ServiceLine[] = [];
  for (const manager of status.managers ?? []) {
    if (manager.state !== "starting" || typeof manager.space !== "string" || !manager.space) continue;
    const title = recordedSpaceName(manager.space) ?? manager.space;
    lines.push({ id: lineId("host", manager.space), label: `${title}'s agent host`, kind: "host" });
  }
  for (const inventory of status.agents) {
    if (inventory.state !== "read" || !Array.isArray(inventory.agents)) return null;
    const space = typeof inventory.space === "string" && inventory.space ? inventory.space : undefined;
    const title = space ? recordedSpaceName(space) ?? space : undefined;
    for (const agent of inventory.agents) {
      if (agent.state !== "running" || typeof agent.name !== "string" || !agent.name) continue;
      const mark = typeof agent.lifecycleUid === "string" && agent.lifecycleUid ? agent.lifecycleUid : agent.name;
      lines.push({ id: lineId("agent", space ?? "unknown", mark), label: title ? `${agent.name} in ${title}` : agent.name, kind: "agent",
        ...(typeof agent.lifecycleUid === "string" && outside?.has(agent.lifecycleUid) ? { keepsRunning: true as const } : {}) });
    }
  }
  return uniqueLines(lines);
}

export async function runningAgentNames(paths: DaemonPaths, opts: Peer, home?: string): Promise<{ lines: ServiceLine[]; runningVersion: string | null; running: boolean } | undefined> {
  try {
    const reply = await queryDaemon({ paths, peerUid: opts.peerUid, peerPid: opts.peerPid });
    if (!reply.ok) return undefined;
    const names = listedAgents(reply.result);
    return names === null ? undefined : { lines: names, runningVersion: versionOf(reply.result.version), running: true };
  } catch (error) {
    if (error instanceof EndpointRefusal && ["NOT_RUNNING", "PEER_NOT_LOCK_OWNER"].includes(error.code)) {
      try {
        const lines = listedAgents({ agents: await offlineHostedAgents(paths, home) });
        return lines === null ? undefined : { lines, runningVersion: null, running: false };
      }
      catch { return undefined; }
    }
    return undefined;
  }
}

/** Whether a running service's own list proves that no agent runs on it: every agent host it knows is stopped or has its agents read,
 *  and none of them runs. A list that is missing or incomplete proves nothing. */
export function provesNoAgents({ managers, agents }: StatusBody): boolean {
  if (!Array.isArray(managers) || !Array.isArray(agents)) return false;
  const read = new Set(agents.filter(row => row.state === "read" && Array.isArray(row.agents) && row.agents.every((agent: { readonly state?: unknown }) => agent.state !== "running")).map(row => row.space));
  return agents.every(row => read.has(row.space)) && managers.every(manager => manager.state === "stopped" || manager.state === "answering" && read.has(manager.space));
}

/** Keep new agents out while a confirmed Restart or Remove runs. A service that cannot hold them back, an old one or one that does
 *  not answer, is still restarted or removed: the person already said yes. */
export async function holdServiceAgents(paths: DaemonPaths, opts: Peer): Promise<{ running: boolean; status?: StatusBody; release(): void } | undefined> {
  const release = tryServiceAdmission(paths);
  if (!release) return undefined;
  try { return await askServiceHold(paths, opts, release); }
  catch { release(); return undefined; }
}

async function askServiceHold(paths: DaemonPaths, opts: Peer, release: () => void): Promise<{ running: boolean; status?: StatusBody; release(): void }> {
  let socket: Awaited<ReturnType<typeof openVerified>>;
  try { socket = await openVerified({ paths, ...opts }); }
  catch (error) {
    if (error instanceof EndpointRefusal && error.code === "NOT_RUNNING") return { running: false, release };
    throw error;
  }
  try {
    const id = randomUUID();
    socket.write(encode({ v: DAEMON_PROTOCOL_VERSION, id, op: "service-hold-admission" }));
    const response = JSON.parse(await readLine(socket, 30_000)) as DaemonResponse;
    socket.on("error", () => {});
    if (response.v !== DAEMON_PROTOCOL_VERSION || response.id !== id || !response.ok || "event" in response) throw serviceBusy();
    return { running: true, status: response.result as StatusBody, release: () => { socket.destroy(); release(); } };
  } catch (error) { socket.destroy(); throw error; }
}

function listed(lines: readonly ServiceLine[] | null): Listed {
  return { state: "needs-confirm", agents: lines?.map(line => line.label) ?? [], lines: [...lines ?? []], ...(lines ? {} : { unread: true as const }) };
}

function identityUnread(): CommandFailure {
  return new CommandFailure("refused", "TARGET_UNAVAILABLE", "We couldn't tell what set it up.", { native: { code: "IDENTITY_UNREADABLE" } });
}

function serviceBusy(): CommandFailure {
  return new CommandFailure("refused", "LIFECYCLE_BLOCKED", "The background service is busy.", { native: { code: "LIFECYCLE_BLOCKED" } });
}

function keptRestart(): CommandFailure {
  return new CommandFailure("refused", "CONFLICT", "Another copy of Cotal runs the background service, so it was not restarted.", { native: { code: "SERVICE_KEPT" } });
}

export function isServiceRun(value: unknown): value is ServiceRun {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const run = value as Record<string, unknown>;
  return Object.keys(run).length === 3 && typeof run.version === "string" && run.version.length > 0 && run.version.length <= 64
    && typeof run.pid === "number" && Number.isSafeInteger(run.pid) && run.pid > 0
    && typeof run.startedAt === "string" && run.startedAt.length <= 40 && Number.isFinite(Date.parse(run.startedAt));
}

function anotherRun(): CommandFailure {
  return new CommandFailure("refused", "CONFLICT", "Another run of the background service took its place. Nothing was changed.", { native: { code: "SERVICE_CHANGED" } });
}

function runUnread(): CommandFailure {
  return new CommandFailure("refused", "TARGET_UNAVAILABLE", "We couldn't tell whether this is still the run of the background service that you were asked about. Nothing was changed.", { native: { code: "SERVICE_RUN_UNREAD" } });
}

/** The process that holds the service's place, by the record it keeps there. A run that ended cleanly leaves that record empty. One that
 *  is missing or damaged says neither who holds the place nor that nobody does. */
type Holder = number | "nobody" | "unread";
function holderOf(paths: DaemonPaths): Holder {
  const { empty, record } = observeLifetimeRecord(paths.lock);
  return record?.pid ?? (empty ? "nobody" : "unread");
}

/** The process that a yes is about. Where no run answered when the person was asked, it is the one that holds the place as the yes arrives. */
function askedHolder(paths: DaemonPaths, asked: ServiceRun | "none" | undefined): Holder | undefined {
  return asked === undefined ? undefined : asked === "none" ? holderOf(paths) : asked.pid;
}

/** A run that gives no answer is known by its process alone. One that has ended is no other run, so what was asked goes ahead. It also goes
 *  ahead where nothing ever told which process it was. */
function assertSameHolder(paths: DaemonPaths, known: Holder | undefined): void {
  const now = holderOf(paths);
  if (known === undefined || now === known || now === "nobody") return;
  throw now === "unread" ? runUnread() : anotherRun();
}

/** The yes to Restart or Remove is for the run of the service that the person was asked about. Another one that took its place is asked
 *  about first, also while it still starts or gives no answer. Where none answered when the person was asked, {@link askedHolder} says
 *  which one is meant. This is the last look before anything stops, while no other Cotal operation can change the service. */
async function assertAsked(paths: DaemonPaths, asked: ServiceRun | "none" | undefined, known: Holder | undefined, held: { readonly running: boolean; readonly status?: StatusBody } | undefined, opts: Peer): Promise<void> {
  if (asked === undefined) return;
  const now = held?.running === false ? undefined : held?.status ?? await answering(paths, opts);
  if (!now) return assertSameHolder(paths, known);
  if (asked === "none" || now.version !== asked.version || now.pid !== asked.pid || now.startedAt !== asked.startedAt) throw anotherRun();
}

async function answering(paths: DaemonPaths, opts: Peer): Promise<StatusBody | undefined> {
  try {
    const reply = await queryDaemon({ paths, peerUid: opts.peerUid, peerPid: opts.peerPid, timeoutMs: HANG_MS });
    return reply.ok ? reply.result : undefined;
  } catch { return undefined; }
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
    const lines = listedAgents(reply.result, agentsOutsideService());
    const runningVersion = versionOf(reply.result.version);
    return { portrait: portraitOf(identity, "running", runningVersion ?? installed, lines), runningVersion };
  } catch (error) {
    // On Linux a service that answers without its lifetime record is still running, and Repair restores the record.
    const stopped = error instanceof EndpointRefusal
      && (error.code === "NOT_RUNNING" || (error.code === "PEER_NOT_LOCK_OWNER" && process.platform !== "linux"));
    if (stopped) {
      const lines = (await runningAgentNames(paths, opts, home))?.lines;
      return { portrait: portraitOf(identity, "stopped", installed, lines ?? null), runningVersion: null };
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
  const lock = await acquireLockAsync(lockPath, { waitMs: 10_000 }).catch(() => { throw serviceBusy(); });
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

/** Stop the recorded service and start it again. Without `confirm` it names what stops and changes nothing. */
export async function restartDesktopService(req: Confirmed, paths: DaemonPaths, home: string | undefined, opts: Peer): Promise<Listed | { state: "restarted"; unit: string }> {
  const known = askedHolder(paths, req.run);
  const { portrait } = await readServicePortrait(paths, home, opts);
  if (portrait.busy) throw serviceBusy();
  if (portrait.availability === "absent") throw new CommandFailure("refused", "TARGET_NOT_FOUND", "No background service is set up.", { native: { code: "SERVICE_ABSENT" } });
  if (!portrait.identityKnown) throw identityUnread();
  if (!portrait.own) throw keptRestart();
  if (req.confirm !== true) return listed(portrait.lines);
  return withServiceLock(paths, async () => {
    // Decided here and not before the wait for the lock: a service that answers by now is restarted like any other, after a last look at
    // which run it is.
    if (process.platform === "win32" && portrait.availability === "unknown") {
      assertSameHolder(paths, known);
      const hung = holderOf(paths);
      if (await hangs(paths, opts)) return restartHung(paths, home, hung);
    }
    const held = await holdServiceAgents(paths, opts);
    try {
      await assertAsked(paths, req.run, known, held, opts);
      return await restartChecked(paths, home, held?.running ?? portrait.availability !== "stopped");
    } finally { held?.release(); }
  });
}

/** A restart is for the service that this installation set up. The one another copy set up is left as it is. */
function assertOwn(paths: DaemonPaths, home: string | undefined): void {
  const identity = claimedIdentity(paths, home);
  if (identity === "busy") throw serviceBusy();
  if (identity === "absent") throw new CommandFailure("refused", "TARGET_NOT_FOUND", "No background service is set up.", { native: { code: "SERVICE_ABSENT" } });
  if (identity === "unread") throw identityUnread();
  if (!identity.same) throw keptRestart();
}

const HANG_MS = 5_000;

/** The service holds its place and gives no answer. One that isn't there, that ends just now or that can't be verified doesn't count. */
async function hangs(paths: DaemonPaths, opts: Peer): Promise<boolean> {
  const silent = (error: unknown) => !(error instanceof EndpointRefusal) && !daemonConnectionLost(error);
  try { await daemonAnswers({ paths, ...opts }, HANG_MS); return false; }
  catch (error) { if (!silent(error)) return false; }
  // A watch stays silent where the service can't put its status together. A plain read says so in words, and that is an answer.
  try { await queryDaemon({ paths, peerUid: opts.peerUid, peerPid: opts.peerPid, timeoutMs: HANG_MS }); return false; }
  catch (error) { return silent(error); }
}

/** Windows restarts a task with the help of the service in it. One that hangs can't help, so it is ended as the person's Stop ends it,
 *  with its agents, and started again as the person's Start starts it, also where its task was deleted. `hung` held the service's place
 *  while it gave no answer: another process there is not ended. The caller holds the service lock. */
async function restartHung(paths: DaemonPaths, home: string | undefined, hung: Holder): Promise<{ state: "restarted"; unit: string }> {
  // What refuses the start refuses before anything ends.
  assertDesktopSetupComplete();
  const { unit } = await stopInstalled(paths, home, undefined, () => {
    assertOwn(paths, home);
    assertSameHolder(paths, hung);
  }, true);
  try {
    await restartWindowsInstalled(paths, home, undefined, undefined, true, true, true);
    clearPersonStop(paths);
  } catch (error) { throw restartFailure("The background service was stopped, and it did not start again.", "RESTART_STOPPED", error); }
  return { state: "restarted", unit };
}

async function restartChecked(paths: DaemonPaths, home: string | undefined, running: boolean): Promise<{ state: "restarted"; unit: string }> {
  assertOwn(paths, home);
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
  return withServiceChange(paths, async () => {
    const identity = installedDaemon(paths, home);
    if (!identity) return { state: "absent" };
    if (!identity.same) return { state: "kept", installed: identity.installed };
    const removed = await applyUninstall(paths, home);
    return { state: removed.state, unit: removed.unit };
  });
}

/** Remove this installation's service after the window has shown what stops and what stays. */
async function removeDesktopService(paths: DaemonPaths, home: string | undefined, opts: Peer, asked?: ServiceRun | "none"): Promise<{ state: "absent" | "kept" | "removed"; unit?: string }> {
  const known = askedHolder(paths, asked);
  const { portrait } = await readServicePortrait(paths, home, opts);
  if (portrait.busy) throw serviceBusy();
  if (portrait.availability === "absent") {
    // Nothing is recorded, but a service that lost its record may still be in the way. The person confirmed its removal.
    const leftover = await uninstallLeftover(paths, home, false, () => assertAsked(paths, asked, known, undefined, opts));
    if (leftover) return { state: "removed", unit: leftover.unit };
    // Another operation may have recorded one while this one waited for its turn. The person was not asked about that one.
    if (claimedIdentity(paths, home) !== "absent") throw new CommandFailure("refused", "CONFLICT", "The background service changed in the meantime. Nothing was removed.", { native: { code: "PLAN_CHANGED" } });
    return { state: "absent" };
  }
  if (!portrait.identityKnown) throw identityUnread();
  if (!portrait.own) return { state: "kept" };
  return withServiceLock(paths, async () => {
    const held = await holdServiceAgents(paths, opts);
    try {
      await assertAsked(paths, asked, known, held, opts);
      return await removeChecked(paths, home, opts);
    } finally { held?.release(); }
  });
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
    return portrait.availability === "running" || portrait.availability === "stopped"
      ? { ...portrait, heldAgents: await heldAgentsForDisplay(home) } : portrait;
  }
  if (req.op === "restart") return restartDesktopService(req, paths, home, opts);
  if (req.confirm !== true && (process.platform === "linux" || process.platform === "darwin")) {
    const identity = claimedIdentity(paths, home);
    if (typeof identity !== "string" && identity.same) {
      const { portrait } = await readServicePortrait(paths, home, opts);
      if (!portrait.own) return { state: "kept" };
      const lines = portrait.lines;
      if (!lines || lines.length || heldNeedsConfirmation(await heldAgentsForDisplay(home))) return listed(lines);
      return removeDesktopService(paths, home, opts);
    }
  }
  return req.confirm === true ? removeDesktopService(paths, home, opts, req.run) : removeForInstaller(paths, home);
}
