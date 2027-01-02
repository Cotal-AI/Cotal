import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, writeFileSync, type Stats } from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { processStartToken } from "./advisory-lock.js";
import { bootIdentity, isBootIdentity, windowsProcessEnded } from "./connector-holder-identity.js";
import { executionIdentity } from "./execution-identity.js";
import { probeLiveness } from "./liveness.js";
import { nativeWin32CreationToken } from "./win32-process.js";

/** What runs from a kept version, written beside the versions themselves. Every Cotal home that shares the installation reads the same
 *  folder, and a home's own records lie in its settings folder, which another home never sees. A record names a process and where its
 *  process id counts, and nothing else. bin/cotal.ts writes one for each process it starts from a kept version, in the same form: it can't
 *  load this module. */
interface RunningRecord {
  v: 1;
  host: string;
  /** Without one it is not known from which start of the computer the process is. Never there on Windows, where the creation time decides. */
  boot?: string;
  /** Linux: the process ids of a container are its own, also where it has the computer's name. */
  space?: string;
  /** Without one it is a start that has not named its process yet. */
  pid?: number;
  start?: string;
}

const AGAIN_MS = 60_000;
const folder = (store: string): string => join(store, ".running");
const text = (value: unknown): value is string => typeof value === "string" && value !== "";
function processSpace(): string | undefined {
  try { return process.platform === "linux" ? readlinkSync("/proc/self/ns/pid") : undefined; } catch { return undefined; }
}

/** When a process started. macOS writes it in the language and time zone of the program that asks, so both are fixed here. */
function startOf(pid: number): string | undefined {
  if (process.platform === "win32") try { return nativeWin32CreationToken(pid); } catch { return undefined; }
  if (process.platform !== "darwin") return processStartToken(pid);
  try {
    return execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)],
      { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"], env: { TZ: "UTC", LC_ALL: "C" } }).trim() || undefined;
  } catch { return undefined; }
}

/** Windows names no owner here. The records there have the rights of npm's folder, as the versions beside them do. */
const own = (info: Stats | undefined): boolean => process.platform === "win32" ? info !== undefined : info?.uid === process.getuid!();

function assertPrivate(directory: string): void {
  const info = lstatSync(directory);
  if (!info.isDirectory() || !own(info) || (process.platform !== "win32" && (info.mode & 0o077) !== 0)) throw new Error(`${directory} is not private to this account`);
}

/** The store and the id of the kept version that this process loaded, where this account owns the store. Another account can read a shared
 *  installation and can't write beside it. */
function loadedVersion(): { store: string; id: string } | undefined {
  // On Windows npm replaces its own folder in place while a program from there goes on, so the check below can miss a file. Such a program
  // runs from no kept version.
  const loaded: unknown = Reflect.get(globalThis, Symbol.for("cotal.execution.identity"))?.loadedEntry;
  if (process.platform === "win32" && !(typeof loaded === "string" && loaded.split(sep).includes(".cotal-generations"))) return undefined;
  const entry = executionIdentity()?.loadedEntry;
  if (!entry) return undefined;
  const container = dirname(dirname(dirname(entry))), store = dirname(container), id = basename(container);
  if (basename(store) !== ".cotal-generations" || !/^[a-f0-9]{32}$/.test(id) || !own(lstatSync(store, { throwIfNoEntry: false }))) return undefined;
  return { store, id };
}

export interface SeatHolder { active: boolean; launched(pid?: number): void; ended(): void }

/** Record an agent that this process is about to start from its own version. The record is there before the agent has a process, so a Manager
 *  that dies in between leaves the version protected until the computer starts again, and on Windows, where the record has no boot, for good.
 *  After `launched` it names the agent's process alone and outlives the Manager. Undefined where this process does not run from a kept version. A write that fails is said once and tried again every
 *  minute: it never stops a start. */
function recordRunningSeat(report: (line: string) => void = line => console.error(line)): Omit<SeatHolder, "active"> | undefined {
  const at = loadedVersion();
  if (!at) return undefined;
  const boot = process.platform === "win32" ? undefined : bootIdentity(), space = processSpace();
  const record: RunningRecord = { v: 1, host: hostname(), ...(boot ? { boot } : {}), ...(space ? { space } : {}) };
  let file: string | undefined, timer: ReturnType<typeof setInterval> | undefined, failed = false;
  const settle = (): void => { clearInterval(timer); timer = undefined; };
  const forget = (path: string | undefined): void => { if (path) try { rmSync(path, { force: true }); } catch { /* A record too many only keeps the version. */ } };
  const write = (): void => {
    const next = join(folder(at.store), `${at.id}-${randomBytes(16).toString("hex")}.json`);
    try {
      mkdirSync(folder(at.store), { recursive: true, mode: 0o700 });
      assertPrivate(folder(at.store));
      try {
        writeFileSync(next, `${JSON.stringify(record)}\n`, { flag: "wx", mode: 0o600 });
        // In one step, so that a clean-up finds one of the two at every moment.
        if (file) renameSync(next, file);
        else file = next;
      } catch (error) { forget(next); throw error; }
      settle();
      if (failed) report("An agent's version of Cotal is now recorded as in use.");
      failed = false;
    } catch (error) {
      // A record that names no process yet protects the version too, so only a missing one is said.
      if (!file && !failed) report(`Cotal can't record that an agent uses this version, and tries again every minute. Until then a clean-up of old versions can remove its files: ${error instanceof Error ? error.message.replace(/[\r\n]+/g, " ") : String(error)}`);
      if (!file) failed = true;
      timer ??= setInterval(write, AGAIN_MS).unref();
    }
  };
  write();
  return {
    launched(pid) {
      if (pid === undefined) return;
      const start = startOf(pid);
      record.pid = pid;
      if (start) record.start = start;
      write();
    },
    ended() { settle(); forget(file); file = undefined; },
  };
}

/** `reserve` with a record beside the kept versions, which is made before it and stays also where it has nothing to reserve. */
export async function withRunningSeat(reserve: () => Promise<SeatHolder>): Promise<SeatHolder> {
  const version = recordRunningSeat();
  try {
    const set = await reserve();
    return version ? { active: true, launched(pid) { version.launched(pid); set.launched(pid); }, ended() { version.ended(); set.ended(); } } : set;
  } catch (error) { version?.ended(); throw error; }
}

/** Whether what a record names has ended. Only then is it true: a record that can't be read, or that another computer or container wrote, is
 *  not shown to have ended. */
function hasEnded(path: string): boolean {
  let record: RunningRecord;
  try {
    const info = lstatSync(path);
    if (!info.isFile() || !own(info) || info.size > 4096) return false;
    record = JSON.parse(readFileSync(path, "utf8")) as RunningRecord;
  } catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT"; /* Its process removed it just now. */ }
  if (!record || record.v !== 1 || !text(record.host) || (record.boot !== undefined && !isBootIdentity(record.boot)) || (record.space !== undefined && !text(record.space)) ||
      (record.start !== undefined && !text(record.start)) || (record.pid !== undefined && (!Number.isSafeInteger(record.pid) || record.pid <= 0))) return false;
  const here = record.host === hostname();
  if (process.platform === "win32") return here && record.pid !== undefined && windowsProcessEnded(record.pid, record.start);
  const boot = bootIdentity();
  // The computer was started again since, and that ended everything on it. Another computer's processes can't be seen from here.
  if (record.boot && boot && record.boot.toLowerCase() !== boot.toLowerCase()) return here;
  if (record.space !== processSpace() || (!(record.boot && boot) && !here) || record.pid === undefined) return false;
  if (probeLiveness(record.pid) === "dead") return true;
  const start = record.start && startOf(record.pid);
  return Boolean(start) && start !== record.start;
}

/** Whether a program of the version `id` can still run, by the records beside the versions. Anything that can't be read counts as running. */
export function keptVersionRuns(store: string, id: string): boolean {
  try {
    if (!lstatSync(folder(store), { throwIfNoEntry: false })) return false;
    assertPrivate(folder(store));
    return readdirSync(folder(store)).some(name => name.startsWith(id) && !hasEnded(join(folder(store), name)));
  } catch { return true; }
}

/** Say that the clean-up is deciding about the version `id`, before it reads the records. Returns the way to take the mark back. */
export function markGoing(store: string, id: string): () => void {
  const mark = join(folder(store), `going-${id}`);
  mkdirSync(folder(store), { recursive: true, mode: 0o700 });
  assertPrivate(folder(store));
  writeFileSync(mark, "", { mode: 0o600 });
  return () => rmSync(mark, { force: true });
}

/** Remove the records of what has ended, such as a program that was killed, and the mark of a clean-up that was. One clean-up runs at a time. */
export function forgetEndedPrograms(store: string): void {
  if (!lstatSync(folder(store), { throwIfNoEntry: false })) return;
  assertPrivate(folder(store));
  for (const name of readdirSync(folder(store))) if (/^going-[a-f0-9]{32}$/.test(name) || hasEnded(join(folder(store), name))) rmSync(join(folder(store), name), { force: true });
}
