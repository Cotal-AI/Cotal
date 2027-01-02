import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { spaceSegment } from "@cotal-ai/workspace";
import { assertSocketPathFits, checkDir, daemonUnitName, daemonUserServiceEnv, EndpointRefusal } from "./endpoint.js";
import { processBirth } from "./lifetime.js";
import { WorkerLaunchFailure } from "./worker-startup-report.js";
import { ManagerStartupError } from "./manager-start-failure.js";
import { retireSystemdEnvironment, systemdEnvironmentProperties, systemdEnvironmentUnits } from "./systemd-environment.js";
import { acquireLockAsync } from "@cotal-ai/core";
import { processEnded } from "@cotal-ai/seat";
import type { DaemonWorkerHost, ManagerHost, ManagerIdentity, ManagerLaunch, SupervisorAttestation } from "./manager-host.js";
import { supervisorLaunchPins, type ServiceRead } from "./manager-supervisor.js";

import { connectUnixManager, listenUnixManager, readUnixManagerRecord, reapUnixManagerSocket } from "./manager-host-unix.js";

const exec = promisify(execFile);
const unavailable = "Linux hosted Managers require systemd-run and a running systemd user manager";
const workerLaunch = Symbol("daemon worker launch");

function processGroup(pid: number): string | undefined {
  return /^0::(\/[^\r\n]*)\n?$/.exec(readFileSync(`/proc/${pid}/cgroup`, "utf8"))?.[1];
}

async function workerExitReason(unit: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  try {
    // CollectMode can unload the failed unit before systemctl can read its exit status.
    const { stdout } = await exec("journalctl", ["--user", "--boot", "--unit", unit, "--no-pager", "-n", "1", "-o", "json",
      "--output-fields=EXIT_CODE,EXIT_STATUS", "MESSAGE_ID=98e322203f7a4ed290d09fe03c09fe15"], { env, timeout: 2000, maxBuffer: 4096 });
    const exit = JSON.parse(stdout);
    if (exit.EXIT_CODE !== "exited") return;
    if (exit.EXIT_STATUS === "200") return "systemd could not enter the worker working directory (200/CHDIR)";
    if (exit.EXIT_STATUS === "203") return "systemd could not execute the worker program (203/EXEC)";
    if (typeof exit.EXIT_STATUS === "string" && /^[1-9][0-9]{0,2}$/.test(exit.EXIT_STATUS)) return `systemd reported worker exit status ${exit.EXIT_STATUS}`;
  } catch { /* The journal may not be available to this user. */ }
}

async function workerLaunchReason(error: { stdout?: string; stderr?: string; code?: string | number; killed?: boolean }, unit: string, env: NodeJS.ProcessEnv): Promise<string> {
  // Native replies can echo paths, environment assignments or command arguments. Only copy known diagnostics.
  for (const output of [error.stderr, error.stdout]) {
    for (const line of output?.split("\n") ?? []) {
      if (/^Failed to start transient service unit: Operation refused, unit cotal-(?:daemon-worker|manager)-[a-f0-9-]+\.service may be requested by dependency only \(it is configured to refuse manual start\/stop\)\.$/.test(line))
        return "systemd refused manual start of the worker unit (it may be requested by dependency only)";
      const unitError = /^Failed to start transient service unit: Unit [A-Za-z0-9_.@-]+\.service (already exists|not found|is masked)\.$/.exec(line);
      if (unitError) return `systemd could not start the worker: a unit ${unitError[1]}`;
      if (/^Failed to start transient service unit: (?:Invalid service type|Invalid service type: exec|Unknown service type exec)\.?$/.test(line)) return "systemd does not support the requested worker service type";
      const reason = /^(Failed to start transient service unit|Failed to connect to (?:bus|(?:the )?(?:system|user) (?:bus|manager))|Failed to find executable .+): (Access denied|Permission denied|Connection refused|No medium found|No such file or directory|Invalid argument|Invalid environment block|Cannot allocate memory|No space left on device|Operation not permitted)\.?$/.exec(line);
      if (reason) return `${reason[1]!.startsWith("Failed to find executable ") ? "Failed to find the worker executable" : reason[1]}: ${reason[2]}`;
    }
  }
  if (typeof error.code === "number") {
    const workerExit = await workerExitReason(unit, env);
    const exit = `systemd-run exited with code ${error.code}`;
    return workerExit ? `${workerExit}; ${exit}` : `${exit} without a usable diagnostic`;
  }
  if (error.killed) return "systemd-run did not complete before its deadline";
  if (error.code === "ENOENT") return "systemd-run was not found";
  if (error.code === "EACCES") return "systemd-run could not be executed: Permission denied";
  if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return "systemd-run exceeded its diagnostic output limit";
  return "systemd-run did not complete and supplied no usable diagnostic";
}

// The manager's environment grows with whatever the desktop session exports, so reading it is bounded
// far above the few properties every other call asks for.
const environmentBytes = 8 * 1024 * 1024;

async function native(command: string, args: string[], env = daemonUserServiceEnv(), timeout = 8000, message: string | { unit: string; worker: boolean } = unavailable): Promise<string> {
  const maxBuffer = args[0] === "show-environment" ? environmentBytes : 16_384;
  try { return (await exec(command, ["--user", "--no-ask-password", ...args], { env, timeout, maxBuffer, windowsHide: true })).stdout.trim(); }
  catch (error) {
    if (typeof message !== "string") {
      const reason = await workerLaunchReason(error as Parameters<typeof workerLaunchReason>[0], message.unit, env);
      if (message.worker) throw new WorkerLaunchFailure(reason);
      if (reason === "systemd-run was not found" || /^Failed to connect to /.test(reason)) throw new Error(unavailable);
      throw new Error(`Could not launch the hosted Manager with the systemd user manager: ${reason.replaceAll("worker", "Manager")}`);
    }
    const { stdout, stderr } = error as { stdout?: string; stderr?: string };
    const text = stdout?.trim();
    if (command === "systemctl" && args[0] === "show" && text && /^LoadState=not-found$/m.test(text) && /^ActiveState=inactive$/m.test(text)) return text;
    const detail = message !== unavailable && stderr?.trim().split("\n")[0]?.slice(0, 400);
    throw new Error(detail ? `${message}: ${detail}` : message);
  }
}

const userManagerSilent = "The user service manager did not answer the check that hosted Managers need before they start";
const silentManager = () => new ManagerStartupError("service-manager-silent", userManagerSilent);

/** Whether the user manager answers `show-environment`. Only the exit status matters, so the output is discarded and its size cannot fail the check. */
function assertUserManagerAnswers(env = daemonUserServiceEnv(), timeout = 8000): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("systemctl", ["--user", "--no-ask-password", "show-environment"], { env, stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    let stderr = "";
    let settled = false;
    const settle = (failure?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (failure === undefined) resolve(); else reject(failure);
    };
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => { if (stderr.length < 4096) stderr += chunk; });
    const timer = setTimeout(() => { child.kill("SIGKILL"); settle(silentManager()); }, timeout);
    child.once("error", error => settle((error as NodeJS.ErrnoException).code === "ENOENT" ? new Error(unavailable) : silentManager()));
    child.once("close", code => settle(code === 0 ? undefined : /^Failed to connect to /m.test(stderr) ? new Error(unavailable) : silentManager()));
  });
}

export function linuxManagerAlive(id: Pick<ManagerIdentity, "pid" | "birth">): boolean {
  const birth = processBirth(id.pid);
  if (birth) {
    if (birth !== id.birth) return false;
    try { return !/^\S+ \(.+\) [ZX] /s.test(readFileSync(`/proc/${id.pid}/stat`, "utf8")); }
    catch (error) { if (processEnded(error)) return false; throw error; }
  }
  try { process.kill(id.pid, 0); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
  }
  throw new Error("Could not verify hosted Manager process lifetime");
}

async function unitAbsent(unit: string): Promise<boolean> {
  const state = await native("systemctl", ["show", "--property=LoadState,ActiveState,Job", unit], undefined, 3000);
  return /^LoadState=not-found$/m.test(state) && /^ActiveState=inactive$/m.test(state) && /^Job=(?:0|)$/m.test(state);
}

async function retireInactiveEnvironment(folder: string, unit: string): Promise<void> {
  if (await unitAbsent(unit)) retireSystemdEnvironment(folder, unit);
}

async function retireStoppedEnvironment(folder: string, unit: string): Promise<void> {
  if (!systemdEnvironmentUnits(folder).includes(unit)) return;
  const lock = await acquireLockAsync(join(folder, "launch.lock"), { waitMs: 5000 });
  try { await retireInactiveEnvironment(folder, unit); } finally { lock.release(); }
}

function prepareEnvironmentFolder(folder: string, refuse: (reason: string) => Error): void {
  const shown = folder.replace(/[^\x20-\x7e]/g, "?").slice(0, 100);
  try { mkdirSync(folder, { recursive: true, mode: 0o700 }); }
  catch (error) { throw refuse(`could not create private systemd environment folder ${shown} (${(error as NodeJS.ErrnoException).code ?? "unknown error"})`); }
  try { checkDir(folder); }
  catch (error) {
    if (error instanceof EndpointRefusal && error.code === "DIR_WRONG_MODE") {
      const command = `chmod 700 '${folder.replaceAll("'", "'\\''")}'`;
      throw refuse(shown === folder && command.length <= 145 ? `private systemd environment folder needs mode 0700; run ${command}` : `private systemd environment folder ${shown} needs mode 0700; run chmod 700 on that folder`);
    }
    if (error instanceof EndpointRefusal && error.code === "DIR_WRONG_OWNER") throw refuse(`private systemd environment folder ${shown} belongs to another user; restore ownership`);
    throw refuse(`could not verify private systemd environment folder ${shown} (${(error as NodeJS.ErrnoException).code ?? "unknown error"})`);
  }
}

async function launchUserUnit(folder: string, unit: string, { node, args, root, env }: ManagerLaunch, properties: readonly string[] = [], message: string | typeof workerLaunch = unavailable, extraEnv: readonly string[] = []): Promise<void> {
  const entries = Object.entries(env).filter(([key, value]) => value !== undefined && (extraEnv.includes(key) || /^(HOME|USER|LOGNAME|PATH|LANG|LC_\w+|TMPDIR|XDG_\w+|COTAL_\w+|DO_NOT_TRACK|NO_COLOR|\w*_PROXY|NODE_EXTRA_CA_CERTS)$/.test(key)));
  const childEnv = { ...daemonUserServiceEnv(), ...Object.fromEntries(entries) };
  const refuse = (reason: string) => message === workerLaunch ? new WorkerLaunchFailure(reason) : new Error(reason);
  prepareEnvironmentFolder(folder, refuse);
  const lock = await acquireLockAsync(join(folder, "launch.lock"), { waitMs: 30_000 }).catch(() => { throw refuse("could not acquire the private systemd environment launch lock within thirty seconds"); });
  try {
    const previousUnits = systemdEnvironmentUnits(folder);
    if (previousUnits.includes(unit)) {
      if (!await unitAbsent(unit)) throw refuse("systemd still has the requested unit loaded or a start job pending");
      retireSystemdEnvironment(folder, unit);
    }
    for (const previous of previousUnits.filter(name => name !== unit).slice(0, 3)) {
      await retireInactiveEnvironment(folder, previous).catch(() => {});
    }
    let environment: string[];
    try { environment = systemdEnvironmentProperties(folder, unit, Object.fromEntries(entries)); }
    catch (error) { if (message === workerLaunch) throw new WorkerLaunchFailure("could not prepare the private systemd environment file"); throw error; }
    try { await native("systemd-run", ["--quiet", "--collect", "--service-type=exec", `--unit=${unit}`, `--working-directory=${root}`,
      ...[...properties, ...environment].map(property => `--property=${property}`),
      "--", ...[node, ...args].map(value => value.replaceAll("$", "$$$$"))], message === workerLaunch ? { ...childEnv, SYSTEMD_COLORS: "0", SYSTEMD_URLIFY: "0" } : childEnv,
    8000, { unit, worker: message === workerLaunch }); }
    catch (error) { await retireInactiveEnvironment(folder, unit).catch(() => {}); throw error; }
  } finally { lock.release(); }
}

async function nativeInvocation(unit: string, id: Pick<ManagerIdentity, "pid" | "birth">, subject: string): Promise<string> {
  const state = await native("systemctl", ["show", "--property=MainPID,ControlGroup,Transient,InvocationID", unit], undefined, 8000, `Could not read the ${subject} unit from systemd`);
  const properties = new Map(state.split("\n").map(row => { const at = row.indexOf("="); return [row.slice(0, at), row.slice(at + 1)]; }));
  const group = properties.get("ControlGroup");
  if (!group || properties.get("Transient") !== "yes" || properties.get("MainPID") !== String(id.pid) || !linuxManagerAlive(id) || processGroup(id.pid) !== group)
    throw new Error(`systemd did not confirm the ${subject} unit's process and cgroup`);
  const invocation = properties.get("InvocationID");
  if (!invocation || !/^[a-f0-9]{32}$/.test(invocation) || /^0+$/.test(invocation)) throw new Error(`systemd did not confirm the ${subject} invocation`);
  return invocation;
}

/** The daemon service's main process, its start token and the service's invocation, as the user manager reports them. */
async function daemonSupervisor(daemonHome: string | undefined): Promise<SupervisorAttestation> {
  const unit = daemonUnitName(daemonHome);
  const state = await native("systemctl", ["show", "--property=Id,LoadState,Transient,ActiveState,MainPID,ControlGroup,InvocationID,NotifyAccess", unit], undefined, 5000, "Could not read the daemon service from systemd");
  const properties = new Map(state.split("\n").map(row => { const at = row.indexOf("="); return [row.slice(0, at), row.slice(at + 1)]; }));
  const pid = Number(properties.get("MainPID"));
  const invocation = properties.get("InvocationID") ?? "";
  const group = properties.get("ControlGroup");
  if (properties.get("Id") !== unit || properties.get("LoadState") !== "loaded" || properties.get("Transient") !== "no" ||
      !["active", "activating", "reloading", "deactivating"].includes(properties.get("ActiveState") ?? "") || !Number.isSafeInteger(pid) || pid <= 0 ||
      !/^[a-f0-9]{32}$/.test(invocation) || /^0+$/.test(invocation) || !group)
    throw new Error("systemd did not attest the daemon service's main process");
  const birth = processBirth(pid);
  if (!birth || processGroup(pid) !== group || processBirth(pid) !== birth) throw new Error("the daemon service's main process changed while it was read");
  return { unit, pid, birth, invocation, notifyAccess: properties.get("NotifyAccess") ?? "" };
}

async function readService(unit: string): Promise<ServiceRead> {
  const state = await native("systemctl", ["show", "--property=Id,ActiveState,MainPID,ControlGroup,InvocationID,BindsTo", unit], undefined, 5000, "Could not read a daemon service from systemd");
  const properties = new Map(state.split("\n").map(row => { const at = row.indexOf("="); return [row.slice(0, at), row.slice(at + 1)]; }));
  return { unit: properties.get("Id") ?? "", mainPid: Number(properties.get("MainPID")) || 0, controlGroup: properties.get("ControlGroup") ?? "",
    invocation: properties.get("InvocationID") ?? "", activeState: properties.get("ActiveState") ?? "", bindsTo: (properties.get("BindsTo") ?? "").split(/\s+/).filter(Boolean) };
}

/** The pins for a hosted Manager unit this daemon process launches, read from the user manager. */
export function linuxSupervisorPins(daemonHome: string | undefined) {
  return supervisorLaunchPins({ daemonUnit: daemonUnitName(daemonHome), env: process.env, pid: process.pid, ownGroup: () => processGroup(process.pid),
    service: readService, pause: ms => new Promise(resolve => setTimeout(resolve, ms)) });
}

export const linuxDaemonWorkerHost: DaemonWorkerHost = {
  async launch(unit, ownerUnit, launch, folder) {
    if (!/^cotal-daemon-worker-[a-f0-9]+-[a-f0-9]+\.service$/.test(unit) || !/^[A-Za-z0-9_.@-]+\.service$/.test(ownerUnit)) throw new Error("Invalid daemon worker unit identity");
    await launchUserUnit(folder, unit, launch, [`BindsTo=${ownerUnit}`, "Restart=on-failure", "RestartSec=1s"], workerLaunch,
      ["DBUS_SESSION_BUS_ADDRESS", "npm_config_prefix", "npm_config_registry", "npm_config_cache", "npm_config_userconfig", "npm_config_globalconfig"]);
  },
  async verify(unit, id) {
    if (await nativeInvocation(unit, id, "daemon worker") !== id.invocation) throw new Error("The daemon worker invocation changed before authentication");
  },
  async stop(unit, folder) {
    try { await native("systemctl", ["stop", unit], undefined, 15_000, "Could not stop the daemon worker unit"); }
    catch (error) {
      const state = await native("systemctl", ["show", "--property=LoadState,ActiveState", unit]);
      if (!/^ActiveState=(inactive|failed)$/m.test(state)) throw error;
    }
    await retireStoppedEnvironment(folder, unit).catch(() => {});
  },
};

export const linuxManagerHost: ManagerHost = {
  location(home, space, paths, ticket) {
    const file = join(home, "daemon", spaceSegment(space), "manager-unit.json");
    const tag = createHash("sha256").update(JSON.stringify([home, space])).digest("hex").slice(0, 20);
    const socket = join(paths.dir!, `m-${tag}.sock`);
    assertSocketPathFits(socket);
    return { file, identity: `${file}.pid`, socket, unit: `cotal-manager-${tag}-${ticket?.nonce.slice(0, 12)}.service` };
  },
  assertAvailable: () => assertUserManagerAnswers(),
  readRecord: file => readUnixManagerRecord(file, 16 * 1024),
  async prepareLaunch() {
    if (!processGroup(process.pid)) throw new Error("Independent hosted Managers require unified cgroup v2");
    await linuxManagerHost.assertAvailable();
  },
  launch(where, launch) {
    return launchUserUnit(join(dirname(where.file), "unit-environment"), where.unit, { ...launch, args: [...launch.args, "--supervised-linux-manager", where.unit] });
  },
  alive: linuxManagerAlive,
  async inactive(where) {
    const state = await native("systemctl", ["show", "--property=LoadState,ActiveState", where.unit]);
    return /^ActiveState=(inactive|failed)$/m.test(state);
  },
  async reap(where) { reapUnixManagerSocket(where.socket); await retireStoppedEnvironment(join(dirname(where.file), "unit-environment"), where.unit).catch(() => {}); },
  verify: (where, id) => nativeInvocation(where.unit, id, "hosted Manager"),
  async signal(where, signal) { await native("systemctl", ["kill", "--kill-who=main", `--signal=${signal}`, where.unit]); },
  async stop(where, id, invocation, _ticket, beforeForce) {
    if (beforeForce && linuxManagerAlive(id)) {
      try {
        if (await nativeInvocation(where.unit, id, "hosted Manager") !== invocation) throw new Error("The hosted Manager invocation changed before stop");
      } catch (error) { if (linuxManagerAlive(id)) throw error; }
    }
    beforeForce?.();
    await native("systemctl", ["stop", where.unit], undefined, 90_000);
    await retireStoppedEnvironment(join(dirname(where.file), "unit-environment"), where.unit).catch(() => {});
  },
  connect(where, id) { return connectUnixManager(where.socket, id.pid, () => linuxManagerAlive(id)); },
  listen(where, receive) { return listenUnixManager(where.socket, receive); },
  ownIdentity: () => ({ invocation: process.env.INVOCATION_ID }),
  supervisor: daemonSupervisor,
};
