// Windows Job Objects contain descendants even after detachment and parent exit. Work created by
// Windows services (including WMI), Task Scheduler, the desktop or a remote computer is outside the job.
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve, toNamespacedPath } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { hardenPrivate, writeSecretFile } from "@cotal-ai/core";
import { resolveOnPath } from "./bin-path.js";
import { osMachineId } from "./machine-identity.js";
import { localWriterGapWin32 } from "./windows-writer-check.js";
import { buildCmdCommandLine, resolveComspec } from "./win-cmd.js";
import { win32ProcessBinding, windowsCommandLine, windowsEnvironmentBlock, type Win32WorkHolder, type Win32WorkJobCounts } from "./win32-process.js";

const RUN = /^work-[0-9a-f]{32}$/;
const NONCE = /^[0-9a-f]{32}$/;
const MACHINE = /^[0-9a-f]{64}$/;
const SID = /^S-1-[\d-]+$/;
const TOKEN = /^[1-9]\d{0,19}$/;
const START_MS = 15_000;
const STOP_MS = 10_000;
const REFUSAL = 125;
const HELPER = new URL("../dist/win32-work-closure.js", import.meta.url);

interface Reference { root: string; id: string }
interface Start extends Reference { command: string; args: readonly string[]; cwd: string; env: NodeJS.ProcessEnv }
interface Launch { application: string; commandLine: string; cwd: string; environment: string }
interface ProcessIdentity { pid: number; token: string }
interface Holder extends ProcessIdentity { handle: string }
interface Host { machine: string; user: string; boot: number | null }
interface Reservation extends Host { boot: number; id: string; nonce: string }
type Decision = { nonce: string; state: "never-started" } | { nonce: string; state: "start"; pid: number; token: string };
interface Started { nonce: string; launcher: Holder; keeper: Holder }

function native() { return win32ProcessBinding(); }
function why(error: unknown): string { return error instanceof Error ? error.message : String(error); }
function uint(value: unknown, max: number): value is number { return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= max; }
function ownProcess(pid: number): ProcessIdentity {
  const token = native().creationToken(pid);
  if (!token || !TOKEN.test(token)) throw new Error("cannot read the Windows launch process's creation identity");
  return { pid, token };
}

function host(): Host {
  const identity = osMachineId();
  if (identity.platform !== "win32" || !identity.source) throw new Error("Windows does not provide a system identity for work closure");
  const machine = createHash("sha256").update("Cotal Windows work closure\0").update(identity.bytes).digest("hex");
  const user = native().userSid();
  let boot: number | null = null;
  try { boot = native().bootId(); } catch { /* Job evidence remains available without boot evidence. */ }
  if (!SID.test(user) || (boot !== null && !uint(boot, 0xffffffff))) throw new Error("Windows returned an invalid host identity");
  return { machine, user, boot };
}

/** A run starts only with its boot on record, so that a later boot can prove its end. */
function startingHost(): Host & { boot: number } {
  const local = host();
  if (local.boot === null) throw new Error("Windows did not report which boot this is, and a run's record needs it");
  return { ...local, boot: local.boot };
}

/** Probe the Windows job support and the installed launcher. */
export function probe(): { supported: true } | { supported: false; reason: string } {
  if (process.platform !== "win32") return { supported: false, reason: "work closure requires Windows" };
  try {
    startingHost();
    if (!existsSync(HELPER) || !["createWorkJob", "joinWorkJob", "openWorkJob", "runWorkCommand", "exitWorkLauncher", "publishWorkRecord", "workParentPid", "ownedWorkJobCounts"]
      .every((name) => typeof (native() as unknown as Record<string, unknown>)[name] === "function"))
      throw new Error("the Windows work launcher or native binding is missing; reinstall this version");
    return { supported: true };
  } catch (error) { return { supported: false, reason: why(error) }; }
}

function directory({ root, id }: Reference): string {
  if (!RUN.test(id)) throw new Error("the reference does not identify a Windows work run");
  return resolve(root, "work-closure", id);
}

function privatePath(path: string): void {
  const gap = localWriterGapWin32(path, true);
  if (gap) throw new Error(`cannot trust Windows work records: ${gap.path} ${gap.reason}`);
}

// Exclusive and atomic publication makes the start decision and an interrupted start mutually
// exclusive across processes. A file is flushed before it can become visible under its final name.
function publish(dir: string, name: string, value: unknown): boolean {
  const target = join(dir, name);
  const temp = join(dir, `.${randomBytes(16).toString("hex")}.pending`);
  writeFileSync(temp, JSON.stringify(value) + "\n", { flag: "wx", flush: true });
  try { return native().publishWorkRecord(toNamespacedPath(temp), toNamespacedPath(target)); }
  finally {
    try { unlinkSync(temp); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
}

function fresh(dir: string, name: string, value: unknown): void {
  if (!publish(dir, name, value)) throw new Error(`the Windows work ${name} record is already present`);
}

function read(dir: string, name: string, limit = 4096, privateRecord = false): Record<string, unknown> | undefined {
  const path = join(dir, name);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > limit)
    throw new Error(`the Windows work ${name} record is not a private regular file`);
  if (privateRecord) privatePath(path);
  let value: unknown;
  try { value = JSON.parse(readFileSync(path, "utf8")); }
  catch (cause) { throw new Error(`the Windows work ${name} record cannot be read`, { cause }); }
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error(`the Windows work ${name} record is malformed`);
  return value as Record<string, unknown>;
}

function isProcess(value: unknown): value is ProcessIdentity {
  const process = value as Partial<ProcessIdentity> | undefined;
  return uint(process?.pid, 0x7fffffff) && process.pid > 0 && typeof process.token === "string" && TOKEN.test(process.token);
}

function fields(record: Record<string, unknown>, ...keys: string[]): boolean {
  return Object.keys(record).length === keys.length && keys.every((key) => Object.hasOwn(record, key));
}

function isHolder(value: unknown): value is Holder {
  const handle = (value as Partial<Holder> | undefined)?.handle;
  return isProcess(value) && typeof handle === "string" && TOKEN.test(handle);
}

function load(dir: string): Reservation {
  const data = read(dir, "reservation", 4096, true);
  if (!data || !fields(data, "id", "nonce", "machine", "user", "boot") || !["id", "nonce", "machine", "user"].every((key) => typeof data[key] === "string") ||
      data.id !== basename(dir) || !RUN.test(data.id as string) || !NONCE.test(data.nonce as string) ||
      !MACHINE.test(data.machine as string) || !SID.test(data.user as string) || !uint(data.boot, 0xffffffff))
    throw new Error("the Windows work reservation is missing, damaged or foreign");
  return data as unknown as Reservation;
}

function sameHost(reservation: Reservation): boolean {
  const local = host();
  if (reservation.machine !== local.machine || reservation.user !== local.user)
    throw new Error("the Windows work record belongs to another computer or user");
  if (local.boot === null) return false;
  if (reservation.boot > local.boot) throw new Error("the Windows work record has a newer boot identity than this computer");
  return reservation.boot < local.boot;
}

function related(dir: string, name: string, nonce: string): Record<string, unknown> | undefined {
  const record = read(dir, name);
  if (record && record.nonce !== nonce) throw new Error(`the Windows work ${name} record belongs to another run`);
  return record;
}

function decision(dir: string, nonce: string): Decision | undefined {
  const record = related(dir, "decision", nonce);
  if (!record) return undefined;
  const valid = record.state === "never-started" ? fields(record, "nonce", "state")
    : record.state === "start" && fields(record, "nonce", "state", "pid", "token") && isProcess(record);
  if (!valid) throw new Error("the Windows work start decision is damaged");
  return record as unknown as Decision;
}

function sameProcess(a: ProcessIdentity, b: ProcessIdentity): boolean { return a.pid === b.pid && a.token === b.token; }
function jobName(nonce: string): string { return `Global\\CotalWork-${nonce}`; }
function asNative(holder: Holder): Win32WorkHolder {
  return { pid: BigInt(holder.pid), token: BigInt(holder.token), handle: BigInt(holder.handle) };
}

function blockVariables(block: string): NodeJS.ProcessEnv {
  return Object.fromEntries(block.split("\0").filter(Boolean).map((entry) => {
    const end = entry.indexOf("=", 1);
    return [entry.slice(0, end), entry.slice(end + 1)];
  }));
}

function commandSpec(input: Start, cwd: string): Launch {
  const { command, args, env } = input;
  const explicit = /[\\/]/.test(command) ? resolve(cwd, command) : command;
  const application = resolveOnPath(explicit, env);
  if (!application) throw new Error(`cannot find the Windows work executable ${JSON.stringify(command)}`);
  const environment = windowsEnvironmentBlock(env);
  switch (extname(application).toLowerCase()) {
    case ".exe": case ".com":
      return { application, commandLine: windowsCommandLine(command, args), cwd, environment };
    case ".bat": case ".cmd": {
      const shell = resolveComspec();
      if (!existsSync(shell)) throw new Error("cannot find the system cmd.exe for the Windows work script");
      let script: string;
      // cmd.exe expands from the block it is given, which holds more than `env` names.
      try { script = buildCmdCommandLine(application, args, blockVariables(environment)); }
      // The builder's reason quotes the argument, and a launch's arguments can be private.
      catch { throw new Error("cmd.exe cannot pass one of the Windows work script's arguments unchanged"); }
      return { application: shell, commandLine: `${windowsCommandLine(shell, [])} ${script}`, cwd, environment };
    }
    default:
      throw new Error("the Windows work command must be a native executable or a batch script");
  }
}

/** Reserve a fresh run and return the command to spawn. `record` opens its start gate once. */
export function prepare(input: Start): { command: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; record(pid: number | undefined): void } {
  const support = probe();
  if (!support.supported) throw new Error(support.reason);
  const dir = directory(input);
  const parent = dirname(dir);
  mkdirSync(parent, { recursive: true });
  privatePath(parent);
  mkdirSync(dir);
  hardenPrivate(dir, "dir");
  privatePath(dir);
  const nonce = randomBytes(16).toString("hex");
  const cwd = resolve(input.cwd);
  const launch = commandSpec(input, cwd);
  const request = join(dir, "request");
  // Keep the command and its environment off both helper command lines, and keep variables such
  // as NODE_OPTIONS out of the launcher itself. The command gets the original environment block.
  writeSecretFile(request, JSON.stringify({ nonce, ...launch }));
  const fd = openSync(request, "r+");
  try { fsyncSync(fd); } finally { closeSync(fd); }
  fresh(dir, "reservation", { ...startingHost(), id: input.id, nonce });
  const args = [fileURLToPath(HELPER), "launch", dir, nonce];
  // node-pty passes an explicit environment block to CreateProcessW. A nonempty system-only
  // block keeps its encoding valid without passing the target's Node options to the launcher.
  const helperEnv = { SystemRoot: dirname(dirname(resolveComspec())) };
  return { command: process.execPath, args, cwd, env: helperEnv, record(pid) {
    if (!uint(pid, 0x7fffffff) || !pid) throw new Error("the Windows work launcher did not start");
    const identity = ownProcess(pid);
    const current = load(dir);
    if (current.nonce !== nonce) throw new Error("the Windows work reservation changed");
    fresh(dir, "decision", { nonce, state: "start", ...identity });
  } };
}

function empty({ active, assigned, listed }: Win32WorkJobCounts): boolean { return active === 0 && assigned === 0 && listed === 0; }

function complete(dir: string, nonce: string): boolean {
  const done = related(dir, "complete", nonce);
  if (!done) return false;
  if (!fields(done, "nonce", "active", "assigned", "listed") || done.active !== 0 || done.assigned !== 0 || done.listed !== 0)
    throw new Error("the Windows work completion record is damaged");
  return true;
}

function markComplete(dir: string, nonce: string): void {
  if (!publish(dir, "complete", { nonce, active: 0, assigned: 0, listed: 0 }) && !complete(dir, nonce))
    throw new Error("the Windows work completion could not be recorded");
}

function forgetRequest(dir: string): void {
  try { unlinkSync(join(dir, "request")); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}

function started(dir: string, nonce: string, start: ProcessIdentity): Started | undefined {
  const record = related(dir, "started", nonce);
  if (!record) return undefined;
  if (!fields(record, "nonce", "launcher", "keeper") || !isHolder(record.launcher) || !isHolder(record.keeper) ||
      !sameProcess(start, record.launcher) || record.keeper.pid === start.pid)
    throw new Error("the Windows work holder record is damaged or names another launch");
  return record as unknown as Started;
}

function endedUnstarted(dir: string, nonce: string): "ended" | undefined {
  if (!complete(dir, nonce)) return undefined;
  const keeper = related(dir, "keeper", nonce);
  if (!keeper || !isHolder(keeper)) throw new Error("the Windows work completion names no keeper");
  return "ended";
}

/** End this run, resolving only after a recorded start refusal, an earlier boot, or a zero job count. */
export async function close(reference: Reference): Promise<void> {
  if (process.platform !== "win32") throw new Error("work closure requires Windows");
  const dir = directory(reference);
  const reservation = load(dir);
  const { nonce } = reservation;
  const earlierBoot = sameHost(reservation);
  let gate = decision(dir, nonce);
  if (earlierBoot) {
    if (gate?.state === "start") { started(dir, nonce, gate); complete(dir, nonce); }
    else if (related(dir, "started", nonce) || related(dir, "keeper", nonce) || complete(dir, nonce))
      throw new Error("the Windows work start records disagree");
    forgetRequest(dir);
    return;
  }
  const done = complete(dir, nonce);
  if (done && gate?.state !== "start") throw new Error("the Windows work completion has no matching start decision");
  if (!gate) {
    if (related(dir, "started", nonce) || related(dir, "keeper", nonce)) throw new Error("the Windows work start decision is missing");
    if (publish(dir, "decision", { nonce, state: "never-started" })) { forgetRequest(dir); return; }
    gate = decision(dir, nonce);
  }
  if (gate?.state === "never-started") {
    if (related(dir, "started", nonce) || related(dir, "keeper", nonce)) throw new Error("the Windows work start records disagree");
    forgetRequest(dir);
    return;
  }
  if (!gate) throw new Error("the Windows work start decision cannot be read");
  const deadline = Date.now() + STOP_MS;
  const start = gate;
  // A launcher that ended before it joined the job started nothing. The keeper then records the empty job.
  const owns = await waitFor(() => started(dir, nonce, start) ?? endedUnstarted(dir, nonce), deadline, "the Windows work launcher never proved job membership");
  if (owns === "ended" || complete(dir, nonce)) { forgetRequest(dir); return; }
  let job;
  try { job = native().openWorkJob(jobName(nonce), asNative(owns.keeper), asNative(owns.launcher)); }
  catch (error) { if (complete(dir, nonce)) return; throw error; }
  try {
    if (!empty(job.counts())) job.terminate();
    await waitFor(() => empty(job.counts()) ? true : undefined, Date.now() + STOP_MS, "the Windows work job did not become empty");
    markComplete(dir, nonce);
  } finally { job.close(); }
}

async function waitFor<T>(check: () => T | undefined, deadline: number, reason: string): Promise<T> {
  do {
    const result = check();
    if (result !== undefined) return result;
    await delay(25);
  } while (Date.now() < deadline);
  throw new Error(reason);
}

function launchRequest(dir: string, nonce: string): Launch {
  const request = read(dir, "request", 8 * 1024 * 1024, true);
  if (!request || request.nonce !== nonce || !["application", "commandLine", "cwd", "environment"].every((key) => typeof request[key] === "string"))
    throw new Error("the Windows work launch request is missing, damaged or foreign");
  forgetRequest(dir);
  return request as unknown as Launch;
}

async function runLauncher(dir: string, nonce: string): Promise<number> {
  const reservation = load(dir);
  if (reservation.nonce !== nonce || sameHost(reservation)) throw new Error("this Windows work launcher has a foreign reservation");
  const self = ownProcess(process.pid);
  const gate = await waitFor(() => decision(dir, nonce), Date.now() + START_MS, "this Windows work launch was not recorded");
  if (gate.state !== "start" || !sameProcess(gate, self)) throw new Error("this Windows work launcher was not authorised to start");
  const spec = launchRequest(dir, nonce);
  const child = spawn(process.execPath, [fileURLToPath(HELPER), "keeper", dir, nonce], { detached: true, windowsHide: true, stdio: "ignore", env: {} });
  let spawnError: Error | undefined;
  child.once("error", (error) => { spawnError = error; });
  child.unref();
  const keeper = await waitFor(() => {
    if (spawnError) throw new Error(`cannot start the Windows work keeper: ${spawnError.message}`);
    if (child.exitCode !== null) throw new Error("the Windows work keeper exited before reporting its job");
    const record = related(dir, "keeper", nonce);
    if (!record) return undefined;
    if (!isHolder(record) || record.pid !== child.pid) throw new Error("this Windows work keeper does not match the one started");
    return record;
  }, Date.now() + START_MS, "the Windows work keeper did not report its job");
  const handle = native().joinWorkJob(jobName(nonce), asNative(keeper));
  fresh(dir, "started", { nonce, launcher: { ...self, handle: String(handle) }, keeper });
  return native().runWorkCommand(spec.application, spec.commandLine, spec.cwd, spec.environment);
}

async function runKeeper(dir: string, nonce: string): Promise<void> {
  const reservation = load(dir);
  const gate = decision(dir, nonce);
  if (reservation.nonce !== nonce || sameHost(reservation) || gate?.state !== "start" || !sameProcess(gate, ownProcess(native().workParentPid())))
    throw new Error("this Windows work keeper has no confirmed launcher");
  const launcher = native().pinProcess(gate.pid);
  try {
    if (launcher.token !== gate.token) throw new Error("the Windows work launcher's PID was reused");
    const handle = native().createWorkJob(jobName(nonce), reservation.user);
    fresh(dir, "keeper", { nonce, ...ownProcess(process.pid), handle: String(handle) });
    for (;;) {
      if (complete(dir, nonce)) return;
      if (launcher.exited()) {
        // A process handle can keep the dead launcher in the job's PID list. Drop it before
        // observing counts, and never accept zero while the launcher can still admit work.
        launcher.close();
        while (!empty(native().ownedWorkJobCounts()) && !complete(dir, nonce)) await delay(100);
        markComplete(dir, nonce);
        return;
      }
      await delay(100);
    }
  } finally { launcher.close(); }
}

if (process.platform === "win32" && process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , mode, dir, nonce] = process.argv;
  try {
    if (mode === "keeper" && dir && nonce) await runKeeper(dir, nonce);
    else if (mode === "launch" && dir && nonce) native().exitWorkLauncher(await runLauncher(dir, nonce));
    else throw new Error("invalid Windows work launcher invocation");
  } catch (error) { console.error(why(error)); process.exitCode = REFUSAL; }
}
