import { AsyncLocalStorage } from "node:async_hooks";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { copyVerifiedBinding } from "./win32-binding-copy.js";

/** One running process. Windows keeps the number of an ended parent on its children, and may give it to another process. */
export interface Win32ProcessRow { readonly pid: number; readonly parent: number; readonly name: string }

/** What one job launch starts: an absolute executable, its full command line (see
 *  {@link windowsCommandLine}), its directory, its environment block (see
 *  {@link windowsEnvironmentBlock}) and the existing log file its output appends to. */
export interface Win32JobLaunch { application: string; commandLine: string; cwd: string; environment: string; log: string }

/** A read-only retained kernel process object. Close it when observation ends. */
export interface Win32ProcessPin { readonly token: string; exited(): boolean; close(): void }
/** One retained member of the subtree captured at stop time, not historical custody. */
export interface Win32TreePin extends Win32ProcessPin { readonly pid: number; terminate(): void }

export interface Win32WorkHolder { pid: bigint; token: bigint; handle: bigint }
export interface Win32WorkJobCounts { active: number; assigned: number; listed: number }
export interface Win32WorkJobPin { counts(): Win32WorkJobCounts; terminate(): void; close(): void }

/** A task of Windows' Task Scheduler, as it is registered. `runs` holds each running instance: its process, Windows' own id for it, and the
 *  session of that process, which is 0 when the process is gone. `userId` is a SID. */
export interface Win32ScheduledTask {
  readonly state: string; readonly enabled: boolean; readonly instances: number; readonly runs: readonly { readonly pid: number; readonly id: string; readonly session: number }[];
  readonly triggers: number; readonly restartCount: number; readonly multipleInstances: number; readonly executionTimeLimit: string; readonly allowDemandStart: boolean;
  readonly actions: number; readonly actionType: number; readonly execute: string; readonly arguments: string; readonly workingDirectory: string;
  readonly userId: string; readonly logonType: number; readonly runLevel: number;
}

/** The shipped Windows binding. `launch` starts one process inside a new job that kills every
 *  member when its last handle closes and allows no breakaway; the job and the launched process
 *  stay held until this process exits, so a process launches at most once. */
export interface Win32ProcessBinding {
  creationToken(pid: number): string | undefined;
  pinProcess(pid: number): Win32ProcessPin;
  processes(): Win32ProcessRow[];
  processTree(pid: number, token: string): Win32TreePin[];
  userSid(): string;
  /** One path's owner and access list, read on the entry itself without following a link. */
  securityInfo(path: string, checkChangePermissions?: boolean, lookupAccountNames?: boolean): import("./windows-writer-gap.js").WindowsSecurity;
  /** Hold a physical directory against replacement until closed. */
  pinDirectory(path: string): { identity: string; close(): void };
  systemDirectory(): string;
  /** Replace a path's whole access list, given as SDDL, in one write. Nothing is inherited afterwards; owner and group stay. */
  replaceAccessList(path: string, list: string): void;
  /** The PATH Windows keeps for the computer and for this account, read where it is stored. */
  accountPath(): { machine?: string; user?: string };
  /** Windows' system ID for this app's publisher, as hex, and its SystemIdentificationSource:
   *  0 none, 1 TPM, 2 UEFI, 3 registry. */
  systemId(): { id: string; source: number };
  /** One task of the root folder. Names ignore case. Undefined only when Windows says there is none; any other failure throws. */
  scheduledTask(name: string): Win32ScheduledTask | undefined;
  /** OS-loader boot sequence, independent of wall-clock changes. Unknown readers throw. */
  bootId(): number;
  createWorkJob(name: string, userSid: string): bigint;
  joinWorkJob(name: string, keeper: Win32WorkHolder): bigint;
  openWorkJob(name: string, keeper: Win32WorkHolder, launcher: Win32WorkHolder): Win32WorkJobPin;
  ownedWorkJobCounts(): Win32WorkJobCounts;
  runWorkCommand(application: string, commandLine: string, cwd: string, environment: string): number;
  exitWorkLauncher(code: number): never;
  workParentPid(): number;
  publishWorkRecord(source: string, dest: string): boolean;
  /** Exact retained-job accounting and complete native process-list counts. */
  accounting(): { active: number; assigned: number; count: number };
  /** Terminate this job and release root references, then require accounting/list zero by deadline. */
  drain(deadlineMs: number): "drained" | "timeout";
  launch(options: Win32JobLaunch): { pid: number; token: string };
  rootExit(): number | undefined;
  jobProcesses(): number[];
  inJob(pid: number): boolean | undefined;
  terminate(code: number): void;
}

const require = createRequire(import.meta.url);
let binding: Win32ProcessBinding | undefined;
const outsideInstall = new AsyncLocalStorage<true>();
const creationBindingUrl = () => new URL(`../build/Release/win32-${process.arch}/creation.node`, import.meta.url);

/** A replacing updater must not map its installed DLL while npm moves or removes that DLL. */
export function withWindowsUpdateIdentity<T>(run: () => T): T {
  return process.platform === "win32" ? outsideInstall.run(true, run) : run();
}

/** Whether this call may load the installed binding: never while it may be about to be replaced. */
export const installedBindingMayLoad = (): boolean => outsideInstall.getStore() === undefined;

/** Load the shipped Node-API binding once. A broken installation is a loud failure, not an unreadable process. */
export function win32ProcessBinding(): Win32ProcessBinding {
  if (process.platform !== "win32" || (process.arch !== "x64" && process.arch !== "arm64"))
    throw new Error(`Windows creation identity is unsupported on ${process.platform}/${process.arch}`);
  if (binding === undefined) {
    let loaded: unknown;
    try {
      const path = creationBindingUrl();
      loaded = require(fileURLToPath(path));
    } catch (cause) { throw new Error("could not load the shipped Windows creation identity binding; reinstall this version", { cause }); }
    binding = checkedBinding(loaded);
  }
  return binding;
}

function checkedBinding(loaded: unknown): Win32ProcessBinding {
  if (loaded === null || typeof loaded !== "object" || !["creationToken", "pinProcess", "processes", "processTree", "userSid", "securityInfo", "accountPath", "systemId", "scheduledTask", "bootId", "accounting", "drain", "launch", "rootExit", "jobProcesses", "inJob", "terminate"].every((name) => typeof (loaded as Record<string, unknown>)[name] === "function"))
    throw new Error("the shipped Windows creation identity binding is missing a reader");
  return loaded as Win32ProcessBinding;
}

/** Load the binding from a verified private copy in `parent`, for a process that must leave the installed
 *  tree free while npm replaces it. It never loads the installed file instead, and it refuses once the
 *  installed file is already loaded. Windows will not delete the copy while this process maps it, so
 *  whoever owns `parent` removes it after this process exits. */
export function win32ProcessBindingFromCopy(parent: string): Win32ProcessBinding {
  if (binding !== undefined) throw new Error("the Windows identity binding is already loaded from the installed tree");
  binding = checkedBinding(require(copyVerifiedBinding(fileURLToPath(creationBindingUrl()), parent)));
  return binding;
}

/** Read through the shipped Node-API binding. A broken installation is not an unreadable PID. */
export function nativeWin32CreationToken(pid: number): string | undefined {
  if (outsideInstall.getStore()) {
    const script = "const token = require(process.argv[1]).creationToken(Number(process.argv[2])); if (token !== undefined) process.stdout.write(token);";
    const result = spawnSync(process.execPath, ["-e", script, fileURLToPath(creationBindingUrl()), String(pid)], {
      timeout: 5_000, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: helperEnvironment(),
    });
    if (result.error || result.status !== 0 || (result.stdout !== "" && !/^\d{1,20}$/.test(result.stdout)))
      throw new Error("could not read the Windows update process creation token");
    return result.stdout || undefined;
  }
  return win32ProcessBinding().creationToken(pid);
}

/** What Windows knows about one process number, read without leaving a handle open on the installed addon. A process that the complete list
 *  doesn't name has ended. One that it names and that can't be opened has no `start`: nothing more is known. It throws when the list can't be read. */
export function windowsHolderEvidence(pid: number): { start?: string; exited: boolean } {
  return readWindowsBinding((binding, pid) => {
    if (!binding.processes().some((row) => row.pid === pid)) return { exited: true };
    let pin: Win32ProcessPin;
    try { pin = binding.pinProcess(pid); } catch { return { exited: false }; }
    try { return { start: pin.token, exited: pin.exited() }; }
    finally { pin.close(); }
  }, pid);
}

/** Every running process. None is opened for it, so other accounts' processes are listed too. */
export function windowsProcesses(): Win32ProcessRow[] {
  return readWindowsBinding((binding) => binding.processes(), null);
}

/** The PATH Windows keeps for the computer and for this account, each with the variables in it filled in. */
export function windowsAccountPath(): { machine?: string; user?: string } {
  return readWindowsBinding((binding) => binding.accountPath(), null);
}

/** What a helper process gets of this one's environment: all but the options for Node, which can load code into it or keep it from starting. */
const helperEnvironment = (): NodeJS.ProcessEnv => Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== "NODE_OPTIONS"));

/** The program, arguments and environment of a short helper process that makes one self-contained native call and prints its answer as
 * JSON. The callback must close over no values and return JSON data. */
export function windowsBindingHelper<A>(read: (binding: Win32ProcessBinding, args: A) => unknown, args: A): [program: string, args: string[], env: NodeJS.ProcessEnv] {
  // A bundler that keeps the names of functions wraps those inside this one in calls of `__name`.
  const script = `const __name = (value) => value, binding = require(process.argv[1]); process.stdout.write(JSON.stringify((${read.toString()})(binding, JSON.parse(process.argv[2]))));`;
  return [process.execPath, ["-e", script, fileURLToPath(creationBindingUrl()), JSON.stringify(args)], helperEnvironment()];
}

/** A self-contained native call, as for {@link windowsBindingHelper}. Self-update runs it in that helper so npm can replace the addon. */
export function readWindowsBinding<A, T>(read: (binding: Win32ProcessBinding, args: A) => T, args: A, helperMs = 5_000): T {
  if (!outsideInstall.getStore()) return read(win32ProcessBinding(), args);
  const [program, argv, env] = windowsBindingHelper(read, args);
  const result = spawnSync(program, argv, {
    timeout: helperMs, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env,
  });
  if (result.error || result.status !== 0) throw new Error("could not read Windows identity through the update helper");
  return JSON.parse(result.stdout) as T;
}

/** How long the members of a stopped tree may take to exit once they were told to. */
export const WINDOWS_TREE_END_DEADLINE_MS = 3_000;
/** The helper's own limit under self-update: the exit deadline, plus up to three captures, plus a node start and the addon load on a
 *  busy computer. When it comes first the stop is unconfirmed, so it is set well clear of the work it bounds. */
export const WINDOWS_TREE_END_HELPER_MS = 15_000;
const WINDOWS_TREE_CAPTURES = 3;

/** End the process tree under `pid` through kernel handles captured from the root's creation token, never by a reusable pid or a
 *  name. With no `token`, the root's token is read here, which is safe only while the caller holds the root as a child it has not
 *  reaped. A capture that fails, as when a member exits or is born during it, is tried again up to `tries` times; one that still fails
 *  ends nothing. True only when every captured member exited within `deadlineMs`. It runs in a self-update helper through its source
 *  text, so it closes over nothing. */
export function endProcessTreeWith(binding: Pick<Win32ProcessBinding, "creationToken" | "processTree">, [pid, token, deadlineMs, tries]: [number, string | null, number, number]): boolean {
  const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  const root = token ?? binding.creationToken(pid);
  if (root === undefined) return false;
  let tree: Win32TreePin[] | undefined;
  for (let attempt = 1; tree === undefined && attempt <= tries; attempt++) {
    try { tree = binding.processTree(pid, root); }
    catch { if (attempt < tries) pause(25); }
  }
  if (tree === undefined) return false;
  try {
    // Windows refuses to end a process that is already ending, so what counts is whether it is gone below.
    for (const member of [...tree].reverse()) try { if (!member.exited()) member.terminate(); } catch { continue; }
    const end = Date.now() + deadlineMs;
    while (!tree.every((member) => member.exited()) && Date.now() < end) pause(20);
    return tree.every((member) => member.exited());
  } finally { for (const member of tree) member.close(); }
}

/** End the tree under `child`, which this process started and has not reaped, within the budget above. The child's handle keeps its pid
 *  from being reused, so its identity can be read when the stop comes. A child that has exited, or a tree that cannot be shown ended, is false. */
export function endWindowsProcessTree(child: { readonly pid?: number; readonly exitCode: number | null; readonly signalCode: NodeJS.Signals | null }): boolean {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return false;
  try { return readWindowsBinding(endProcessTreeWith, [child.pid, null, WINDOWS_TREE_END_DEADLINE_MS, WINDOWS_TREE_CAPTURES] as [number, string | null, number, number], WINDOWS_TREE_END_HELPER_MS); }
  catch { return false; }
}

/** One argument as the Microsoft C runtime parses it back, quoted the way libuv quotes a spawn's
 *  arguments, so a job launch passes the same argv a Node spawn did. */
function quoteArgument(arg: string): string {
  if (arg === "") return '""';
  if (!/[ \t"]/.test(arg)) return arg;
  if (!/["\\]/.test(arg)) return `"${arg}"`;
  let quoted = '"', backslashes = 0;
  for (const char of arg) {
    if (char === "\\") { backslashes++; continue; }
    quoted += char === '"' ? `${"\\".repeat(backslashes * 2 + 1)}"` : `${"\\".repeat(backslashes)}${char}`;
    backslashes = 0;
  }
  return `${quoted}${"\\".repeat(backslashes * 2)}"`;
}

/** The command line for `program` and `args`. A NUL cannot cross the call, so it is refused. */
export function windowsCommandLine(program: string, args: readonly string[]): string {
  if ([program, ...args].some((part) => part.includes("\0"))) throw new Error("a Windows command line cannot carry a NUL character");
  return [program, ...args].map(quoteArgument).join(" ");
}

/** Variables a Windows child needs, which libuv copies from the parent when an environment omits them. */
const REQUIRED = ["HOMEDRIVE", "HOMEPATH", "LOGONSERVER", "PATH", "SYSTEMDRIVE", "SYSTEMROOT", "TEMP", "USERDOMAIN", "USERNAME", "USERPROFILE", "WINDIR"];

/** `env` as a Windows environment block, sorted by name without regard to case, with the variables
 *  Windows needs filled from `parent` as libuv does. Two names that differ only in case are refused. */
export function windowsEnvironmentBlock(env: NodeJS.ProcessEnv, parent: NodeJS.ProcessEnv = process.env): string {
  const entries = new Map<string, [string, string]>();
  const add = (name: string, value: string | undefined) => {
    if (value === undefined) return;
    if (!/^=?[^=\0]+$/.test(name) || value.includes("\0")) throw new Error(`invalid environment variable ${JSON.stringify(name)} for a Windows launch`);
    const key = name.toUpperCase();
    if (entries.has(key)) throw new Error(`the environment names ${key} more than once`);
    entries.set(key, [name, value]);
  };
  for (const [name, value] of Object.entries(env)) add(name, value);
  for (const name of REQUIRED) {
    if (entries.has(name)) continue;
    const found = Object.keys(parent).find((key) => key.toUpperCase() === name);
    if (found !== undefined) add(found, parent[found]);
  }
  const sorted = [...entries.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return sorted.map(([, [name, value]]) => `${name}=${value}\0`).join("");
}
