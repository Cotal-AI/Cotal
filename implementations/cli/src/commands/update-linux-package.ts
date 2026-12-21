import { spawnSync } from "node:child_process";
import { closeSync, constants, fstatSync, openSync, readdirSync, readSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { CommandFailure, writeResult, type Presentation } from "@cotal-ai/workspace";
import { cliPackageRoot } from "../seed/paths.js";
import type { CommandResult } from "./update-process.js";
import { readPointer, type PointerReading } from "./update-linux-pointer.js";
import { attributeStart, resultOf, type LinuxUpdatePointers, type LinuxUpdateReading, type LinuxUpdateResult, type StartObservation, type UnitRead } from "./update-linux-reading.js";
import { parseRunFile, type RunFile } from "./update-linux-runs.js";
import { installMode, installPolicy, mayPrompt, type PackageUpdateMode } from "./update-linux-unit.js";

/** The system updater's state folder, its run records and their bounds (result record v8 §3 and §9). */
const STATE = "/var/lib/cotal-package-update";
const RUNS = join(STATE, "runs");
const RUN_NAME = /^[0-9a-f]{32}\.json$/;
const MAX_BYTES = 4096;
/** At most this many run files are read; above it nothing is graded (v8 §9 bounds). */
const MAX_RUNS = 64;
/** How long one systemctl read may take. The start has no such bound: it may wait for a run, or for an administrator's approval. */
const READ_MS = 5_000;
/** How many times the runs are read after the start, one second apart, while the attributed run has not ended. */
const READS = 10;

/** The system updater's units, one instance per mode. */
const UNIT = (mode: PackageUpdateMode) => `cotal-package-update@${mode}.service`;

/** What `cotal update` finds about the installation it runs from. */
export type PackageInstall =
  | { readonly kind: "none" }
  | { readonly kind: "worker-absent" }
  | { readonly kind: "package"; readonly worker: string };

function isFile(path: string): boolean {
  try { return statSync(path).isFile(); } catch { return false; }
}

/**
 * Whether the installation this CLI runs from belongs to the Linux package. The package puts the bundled runtime at `<root>/runtime`
 * and `package-format` and the system updater's `package-update` beside it. A CLI from npm has neither beside its package root. The
 * test reads only that folder and runs nothing.
 */
export function packageInstall(platform: NodeJS.Platform = process.platform): PackageInstall {
  if (platform !== "linux") return { kind: "none" };
  let root: string;
  try { root = cliPackageRoot(); } catch { return { kind: "none" }; }
  if (!isFile(join(root, "desktop-runtime.json"))) return { kind: "none" };
  const beside = dirname(root);
  if (!isFile(join(beside, "package-format"))) return { kind: "none" };
  const worker = join(beside, "package-update");
  return isFile(worker) ? { kind: "package", worker: realpathSync(worker) } : { kind: "worker-absent" };
}

/** The worker path in the `argv[]=` form `systemctl show --property=ExecStart --value` prints, or undefined when there is none. The form
 *  is assumed until a real systemd is read; any other shape reads as undefined. */
export function workerOf(shown: string): string | undefined {
  const argv = /argv\[\]=([^;]*?)\s*(?:;|\})/.exec(shown);
  const [, worker, ...mode] = argv?.[1]?.trim().split(/\s+/) ?? [];
  return worker !== undefined && worker.startsWith("/") && mode.length === 1 ? worker : undefined;
}

interface UpdaterRuntime {
  spawn(file: string, args: string[], env: NodeJS.ProcessEnv, inherit?: boolean): CommandResult;
  readonly env: NodeJS.ProcessEnv;
}

/** One systemctl read of the selected unit, bounded by {@link READ_MS}; undefined when it fails or times out. */
function readUnit(rt: UpdaterRuntime, args: readonly string[], mode: PackageUpdateMode): string | undefined {
  const shown = spawnSync("systemctl", ["--system", "--no-pager", "show", ...args, UNIT(mode)], { env: rt.env, encoding: "utf8", timeout: READ_MS, killSignal: "SIGKILL" });
  return shown.status === 0 && !shown.error ? shown.stdout : undefined;
}

/** Whose updater the selected unit is, from its own effective definition, which a drop-in can change where the unit file does not. */
function unitOwner(rt: UpdaterRuntime, worker: string, mode: PackageUpdateMode): "this" | "other" | "unreadable" {
  const shown = readUnit(rt, ["--property=ExecStart", "--value"], mode);
  const named = shown === undefined ? undefined : workerOf(shown);
  return named === undefined ? "unreadable" : named === worker ? "this" : "other";
}

const noUpdateStarted = "no update was started";

/** The unit names another installation's worker. */
function notThisInstallation(): CommandFailure {
  return new CommandFailure("refused", "UNSUPPORTED", "this Cotal installation is not the one the system updater updates", { remedy: noUpdateStarted });
}

/** The unit's definition could not be read, or systemctl refused to start it. Nothing ran. */
function notStarted(): CommandFailure {
  return new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", "the system updater did not start", { remedy: noUpdateStarted });
}

/** The start itself failed with nothing started. The likely cause is named, not claimed: systemctl gives one status for many. */
function startFailed(): CommandFailure {
  return new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", "the system updater did not start",
    { remedy: "No update was started. If an administrator must approve updates on this computer, run it from the desktop session or as an administrator." });
}

/** A package that has the runtime and its format marker but not its updater is damaged. */
export function workerAbsent(): CommandFailure {
  return new CommandFailure("refused", "UNSUPPORTED", "this Cotal package is missing its system updater", { remedy: "install the Cotal package again" });
}

/** The machine's automatic-install setting could not be read, so no unit is chosen and none is started. */
function settingUnread(): CommandFailure {
  return new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", "the system updater's automatic-install setting could not be read", { remedy: noUpdateStarted });
}

/** The selected unit's state and invocation from one read, so both belong to the same moment; undefined when the read fails. */
function unitState(rt: UpdaterRuntime, mode: PackageUpdateMode): UnitRead | undefined {
  const shown = readUnit(rt, ["--property=ActiveState", "--property=InvocationID"], mode);
  if (shown === undefined) return undefined;
  const value = (key: string) => shown.split("\n").find(line => line.startsWith(`${key}=`))?.slice(key.length + 1).trim();
  const activeState = value("ActiveState"), invocationId = value("InvocationID");
  if (!activeState || invocationId === undefined) return undefined;
  return { activeState, ...(invocationId === "" ? {} : { invocationId }) };
}

/** The run files' names; none when the folder is absent, and undefined when it cannot be listed or holds more than {@link MAX_RUNS}. */
function runNames(): string[] | undefined {
  let names: string[];
  try { names = readdirSync(RUNS).filter(name => RUN_NAME.test(name)); }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? [] : undefined; }
  return names.length > MAX_RUNS ? undefined : names;
}

/** One run file's text, or undefined unless it is a regular file of at most 4096 bytes that reads. Opened non-blocking, so a FIFO or
 *  other special entry is never waited on, and without following a link; its type is read from the open descriptor. */
function runText(name: string): string | undefined {
  return boundedText(join(RUNS, name));
}

/**
 * Both pointers as readPointer read them, in the order pausedBy relies on: last-install; when it names a run, that run's file through
 * the run-file reader; then last-installed, so it is read after that run was seen ended. last-install is then read once more, and
 * when that second read differs from the first, a later run wrote it between the reads, so its run is given as "none", which says
 * nothing about a pause. With the automatic-install setting, which picks the words while installs are paused and the administrator
 * remedy.
 */
function pointers(): LinuxUpdatePointers {
  const lastInstall = readPointer(join(STATE, "last-install.json"));
  let lastInstallRun = lastInstall.reading === "names" ? runState(lastInstall.run) : undefined;
  const lastInstalled = readPointer(join(STATE, "last-installed.json"));
  if (lastInstallRun !== undefined && !samePointer(lastInstall, readPointer(join(STATE, "last-install.json")))) lastInstallRun = "none";
  return { lastInstalled, lastInstall, ...(lastInstallRun === undefined ? {} : { lastInstallRun }), policy: installPolicy(STATE) };
}

/** Whether two reads of a pointer gave the same answer: the same word, and the same run when they name one. */
function samePointer(first: PointerReading, second: PointerReading): boolean {
  return first.reading === second.reading && (first.reading !== "names" || (second.reading === "names" && first.run === second.run));
}

/** Whether a run's file reads as a valid run that has ended, one still running, or neither (absent, unreadable, or not a run). */
function runState(run: string): "ended" | "running" | "none" {
  const name = `${run}.json`, text = runText(name);
  if (text === undefined || parseRunFile(name, text).reading !== "valid") return "none";
  const state = (JSON.parse(text) as RunFile).state;
  return state === "ended" ? "ended" : state === "running" || state === "waiting" ? "running" : "none";
}

function boundedText(path: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    if (!fstatSync(fd).isFile()) return undefined;
    const buffer = Buffer.alloc(MAX_BYTES + 1);
    const length = readSync(fd, buffer, 0, buffer.length, 0);
    return length > MAX_BYTES ? undefined : buffer.subarray(0, length).toString("utf8");
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** The runs as they read now: each file that parses, and the name of each that does not, or undefined when they cannot be listed. */
function runsNow(): StartObservation["after"] | undefined {
  const names = runNames();
  if (names === undefined) return undefined;
  const files: unknown[] = [], unreadableNames: string[] = [];
  for (const name of names) {
    const text = runText(name);
    if (text === undefined || parseRunFile(name, text).reading === "unreadable") unreadableNames.push(name);
    else files.push(JSON.parse(text));
  }
  return { files, unreadableNames };
}

const isRun = (value: unknown): value is RunFile => !!value && typeof value === "object" && typeof (value as RunFile).run === "string";

/** Whether a run the start could be waiting on, the joined invocation's or a new one of this mode, has not ended yet. */
function awaitingRun(after: StartObservation["after"], before: StartObservation["before"], mode: PackageUpdateMode): boolean {
  const listed = new Set(before.names);
  const joined = before.unit.activeState === "activating" ? before.unit.invocationId : undefined;
  return after.files.some(file => isRun(file) && file.state !== "ended" && (file.run === joined || (!listed.has(`${file.run}.json`) && file.mode === mode)));
}

/** Which run the start produced, by name (v8 §9), read up to {@link READS} times while that run has not ended. */
function attributed(mode: PackageUpdateMode, before: StartObservation["before"], startExit: number): { reading: LinuxUpdateReading; file?: RunFile } {
  for (let read = 1; ; read++) {
    const after = runsNow();
    if (after === undefined) return { reading: { reading: "unknown" } };
    const reading = attributeStart({ mode, before, after, startExit });
    if (reading.reading !== "unproven" || read >= READS || !awaitingRun(after, before, mode)) {
      const file = after.files.find((candidate): candidate is RunFile => isRun(candidate) && candidate.run === reading.run);
      return { reading, ...(file ? { file } : {}) };
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
  }
}

/** A result that changed nothing it cannot prove is written; every other result is the run's failure. */
function report(presentation: Presentation, mode: PackageUpdateMode, reading: LinuxUpdateReading, result: LinuxUpdateResult): void {
  if (result.outcome !== "ok" && result.outcome !== "no-op")
    throw new CommandFailure(result.outcome, result.code ?? "OPERATION_UNKNOWN", result.message, result.remedy === undefined ? {} : { remedy: result.remedy });
  writeResult(presentation, {
    command: "update", target: null, result: { kind: "update-package", mode, reading: reading.reading, message: result.message },
    noOp: result.outcome === "no-op",
    // A result that succeeded while installs are paused keeps its outcome and exit, and says so as one warning.
    ...(result.warning === undefined ? {} : { warnings: [{ code: "UPDATES_PAUSED", target: null, message: result.warning }] }),
  }, (r) => ({ sections: [{ blocks: [{ kind: "lines", lines: [r.message] }] }] }));
}

/**
 * Update through the system updater the desktop's Update button uses, and report the run it produced. A check starts the check unit;
 * an update starts the unit the machine's automatic-install setting picks, and none while the setting is unread. The selected unit's
 * own definition is read before any start, and a unit already running is joined rather than started. Only the administrator unit
 * may ask for approval. The start's exit status is not the result: the run record is, attributed by name, read with the
 * last-installed pointer (update-linux-pointer.ts) and the automatic-install setting. Every systemctl read is bounded; one that
 * fails or times out starts nothing. Nothing is written, and none of the CLI's locks is taken.
 */
export function updateThroughSystemUpdater(rt: UpdaterRuntime, request: "self" | "check", worker: string, presentation: Presentation): void {
  const mode = request === "check" ? "check" : installMode(installPolicy(STATE));
  if (mode === undefined) throw settingUnread();
  const owner = unitOwner(rt, worker, mode);
  if (owner === "other") throw notThisInstallation();
  if (owner === "unreadable") throw notStarted();
  const unit = unitState(rt, mode);
  if (unit === undefined) throw notStarted();
  const names = runNames();
  // An unread listing before a fresh start refuses with nothing started; while a run of this unit is already in progress, the
  // reading of that run is unknown, never a refusal.
  if (names === undefined && unit.activeState === "activating") return report(presentation, mode, { reading: "unknown" }, resultOf({ reading: "unknown" }));
  if (names === undefined) throw notStarted();
  // A run of this unit is already in progress: it is joined and reported, and nothing is started (v8 §9 B).
  const prompts = mayPrompt(mode);
  const startExit = unit.activeState === "activating" ? 0
    : rt.spawn("systemctl", ["--system", ...(prompts ? [] : ["--no-ask-password"]), "start", UNIT(mode)], rt.env, prompts).status ?? -1;
  const { reading, file } = attributed(mode, { names, unit }, startExit);
  if (reading.reading === "unproven" && startFailedQuietly(rt, mode, names, startExit)) throw startFailed();
  report(presentation, mode, reading, resultOf(reading, file, pointers()));
}

/**
 * Whether a start that systemctl answered with a definite failure left nothing behind: no run file is new, and the unit is not
 * running after it. The worker writes its waiting record before it takes the lock, long before it installs, so with no new file
 * nothing was installed. A start that ended with no status (a signal) or a unit that runs anyway proves nothing, and stays unknown.
 */
function startFailedQuietly(rt: UpdaterRuntime, mode: PackageUpdateMode, before: readonly string[], startExit: number): boolean {
  if (!Number.isInteger(startExit) || startExit <= 0) return false;
  const after = runNames();
  if (after === undefined || after.some(name => !before.includes(name))) return false;
  const unit = unitState(rt, mode);
  return unit !== undefined && unit.activeState !== "activating" && unit.activeState !== "active";
}
