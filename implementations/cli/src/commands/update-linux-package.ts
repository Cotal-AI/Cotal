import { spawn, spawnSync } from "node:child_process";
import { readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { CommandFailure, writeResult, type Presentation } from "@cotal-ai/workspace";
import { cliPackageRoot } from "../seed/paths.js";
import type { CommandResult } from "./update-process.js";
import { readPointer, readText } from "./update-linux-pointer.js";
import { attributeStart, LINUX_UPDATE_ADMINISTRATOR_REMEDIES, LINUX_UPDATE_REFUSAL_SENTENCES, reconcileRun, resultOf, unitStopped, type LinuxUpdatePointers, type LinuxUpdateReading, type LinuxUpdateResult, type StartObservation, type UnitRead } from "./update-linux-reading.js";
import { parseRunFile, readingOf, type RunFile } from "./update-linux-runs.js";
import { installMode, installPolicy, mayPrompt, type PackageUpdateMode } from "./update-linux-unit.js";

/** The system updater's state folder, its run records and their bounds (result record v8 §3 and §9). */
const STATE = "/var/lib/cotal-package-update";
const RUNS = join(STATE, "runs");
const RUN_NAME = /^[0-9a-f]{32}\.json$/;
/** At most this many run files are read; above it nothing is graded (v8 §9 bounds). */
const MAX_RUNS = 64;
/** How long one systemctl read may take. The start has no such bound: it may wait for a run, or for an administrator's approval. */
const READ_MS = 5_000;
/** How many times the runs are read after the start, one second apart, while the attributed run has not ended. */
const READS = 10;

/** The system updater's units, one instance per mode. */
const RUN_MODES = ["check", "install", "admin-install", "scheduled"] as const;
type RunMode = typeof RUN_MODES[number];
const UNIT = (mode: RunMode) => `cotal-package-update@${mode}.service`;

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
  out(line: string): void;
  readonly env: NodeJS.ProcessEnv;
}

/** One systemctl read of the selected unit, bounded by {@link READ_MS}; undefined when it fails or times out. */
function readUnit(rt: UpdaterRuntime, args: readonly string[], mode: RunMode): string | undefined {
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

/** What can help after a start that failed: a terminal to ask for a password in, an administrator after it was asked for, or a look at the unit. */
type NextStep = "terminal" | "administrator" | "unit";
function failedRemedy(request: "self" | "check", mode: PackageUpdateMode, next: NextStep): string {
  if (next === "unit") return `No update was started. \`systemctl status ${UNIT(mode)}\` says why.`;
  const terminal = `Run \`cotal update --${request}\` in a terminal, where it can ask for an administrator's password.`;
  if (request === "check") return `No update was started. ${next === "terminal" ? terminal : "The check needs an administrator's password."}`;
  return `No update was started. ${next === "terminal" ? `${terminal} ` : ""}An administrator can install it with \`sudo systemctl start cotal-package-update@admin-install.service\`.`;
}

/** The start itself failed with nothing started. Only a refusal by the system is claimed: systemctl gives one status for all other causes. */
function startFailed(remedy: string, denied: boolean): CommandFailure {
  return denied ? new CommandFailure("refused", "PERMISSION_DENIED", LINUX_UPDATE_REFUSAL_SENTENCES["administrator-refused"]!, { remedy })
    : new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", "the system updater did not start", { remedy });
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
function unitState(rt: UpdaterRuntime, mode: RunMode): UnitRead | undefined {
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

/** One run file's text through the pointer's bounded read (update-linux-pointer.ts readText), or undefined unless it gives the whole
 *  file: a regular file of at most 4096 bytes, read to its end. */
function runText(name: string): string | undefined {
  return readText(join(RUNS, name));
}

/** Read the attempted install first, then its proof, in the same order as the worker's gate. */
function pointers(): LinuxUpdatePointers {
  return {
    lastInstall: readPointer(join(STATE, "last-install.json")),
    lastInstalled: readPointer(join(STATE, "last-installed.json")),
    policy: installPolicy(STATE),
  };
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

/** The files a start could be waiting on. A joined start follows only the invocation it joined. */
function awaitedFiles(after: StartObservation["after"], before: StartObservation["before"], mode: PackageUpdateMode): RunFile[] {
  const listed = new Set(before.names);
  return after.files.filter((file): file is RunFile => isRun(file) && file.mode === mode && (before.unit.activeState === "activating"
    ? file.run === before.unit.invocationId : !listed.has(`${file.run}.json`)));
}

interface AttributionReads {
  runs(): StartObservation["after"] | undefined;
  unit(mode: RunMode): UnitRead | undefined;
  pointers(): LinuxUpdatePointers;
  wait(): void;
}

/** Unknown records can hide an install; multiple unended records for this mode leave the candidate ambiguous. */
function canReconcile(after: StartObservation["after"], run: RunFile): boolean {
  return !after.unreadableNames?.length && after.files.every(file => isRun(file) && readingOf(file, file.run) === "valid"
    && (file.run === run.run || file.mode !== run.mode || file.state === "ended"));
}

/** Read the matching record after the unit answers, once this invocation has stopped advancing. */
function reconcileStopped(run: RunFile, unit: UnitRead, mode: PackageUpdateMode, before: StartObservation["before"],
  attribute: (after: StartObservation["after"]) => LinuxUpdateReading, io: AttributionReads): {
    reading: LinuxUpdateReading; after?: StartObservation["after"]; retry?: boolean;
  } {
  const after = io.runs();
  if (!after) return { reading: { reading: "unknown" } };
  const reading = attribute(after);
  if (reading.reading !== "unproven") return reading.run === run.run ? { reading, after } : { reading: { reading: "unconfirmed" } };
  const [same, competitor] = awaitedFiles(after, before, mode);
  if (!same || competitor || same.run !== run.run || !canReconcile(after, same)) return { reading: { reading: "unconfirmed" } };
  const reconciled = reconcileRun(same, unit);
  if (reconciled.reading !== "did-not-run") return { reading: reconciled, after };
  const otherCanRun = RUN_MODES.some(otherMode => {
    if (otherMode === mode) return false;
    const answer = io.unit(otherMode);
    return !answer || !unitStopped(answer);
  });
  if (otherCanRun) return { reading: { reading: "unconfirmed" }, retry: true };
  // An installer could have reached install and died before its unit answered. Use the records left after those answers.
  const fresh = io.runs();
  if (!fresh || !canReconcile(fresh, same))
    return { reading: { reading: "unconfirmed" } };
  const [waiter, other] = awaitedFiles(fresh, before, mode);
  if (!waiter || other || waiter.run !== same.run || waiter.started !== same.started || waiter.state !== "waiting")
    return { reading: { reading: "unconfirmed" } };
  const installing = fresh.files.some(file => isRun(file) && file.run !== same.run && file.state !== "ended" && file.stage === "install");
  return { reading: { reading: installing ? "unconfirmed" : "stopped-before-install" }, after: fresh };
}

/** Which run the start produced. Poll while it or a lock holder can still finish. */
export function attributed(mode: PackageUpdateMode, before: StartObservation["before"], startExit: number, io: AttributionReads): {
  reading: LinuxUpdateReading; file?: RunFile; runMode: string; pointers?: LinuxUpdatePointers;
} {
  const attribute = (after: StartObservation["after"]) => attributeStart({ mode, before, after, startExit });
  const result = (reading: LinuxUpdateReading, after: StartObservation["after"]) => {
    const named = (run?: string) => after.files.find((candidate): candidate is RunFile => isRun(candidate) && candidate.run === run);
    const file = named(reading.run);
    // A joined invocation's own record decides the sentence, even when its mode is not this unit's.
    const joined = before.unit.activeState === "activating" ? named(before.unit.invocationId) : undefined;
    const pointers = io.pointers();
    const installed = pointers.lastInstalled;
    const installedRun = installed.reading === "names" ? after.files.find(candidate => isRun(candidate) && candidate.run === installed.run) : undefined;
    return { reading, file, runMode: (file ?? joined)?.mode ?? mode, pointers: { ...pointers, installedRun } };
  };
  const unknown = { reading: { reading: "unknown" }, runMode: mode };
  for (let read = 1; ; read++) {
    const after = io.runs();
    if (!after) return unknown;
    const reading = attribute(after);
    const [run, other] = awaitedFiles(after, before, mode);
    if (reading.reading !== "unproven" || !run || other || run.state === "ended" || !canReconcile(after, run)) return result(reading, after);
    const unit = io.unit(mode);
    if (unit?.invocationId === run.run && unitStopped(unit)) {
      const observed = reconcileStopped(run, unit, mode, before, attribute, io);
      if (!observed.retry || read >= READS) return result(observed.reading, observed.after ?? after);
    } else if (unit?.invocationId && unit.invocationId !== run.run) {
      return result({ reading: "unconfirmed" }, after);
    }
    if (read >= READS) return result(reading, after);
    io.wait();
  }
}

type InstallPause = "clear" | "running" | "paused" | "unknown";
const PAUSED = "Installs are paused because Cotal couldn’t confirm whether the last update finished.";
const PAUSE_UNREAD = "Cotal couldn’t read whether installs are paused.";

/** Ask the installed worker after attributing the run; it alone decides whether installs are paused. */
function readInstallPause(worker: string, env: NodeJS.ProcessEnv): Promise<InstallPause> {
  return new Promise(resolve => {
    const child = spawn("/bin/bash", [worker, "paused"], { env, detached: true, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    let output = "", stopped = false;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      if (child.pid !== undefined) try { process.kill(-child.pid, "SIGKILL"); } catch { /* the process group has exited */ }
      child.stdout.destroy();
    };
    const timer = setTimeout(stop, 20_000);
    child.stdout.setEncoding("utf8").on("data", (text: string) => {
      if (output.length + text.length > 8) stop();
      else output += text;
    });
    child.stdout.on("error", stop);
    child.once("error", stop);
    child.once("close", code => {
      clearTimeout(timer);
      const word = output.endsWith("\n") ? output.slice(0, -1) : output;
      resolve(!stopped && code === 0 && (word === "clear" || word === "running" || word === "paused") ? word : "unknown");
    });
  });
}

async function report(presentation: Presentation, mode: PackageUpdateMode, reading: LinuxUpdateReading, result: LinuxUpdateResult,
  worker: string, env: NodeJS.ProcessEnv): Promise<void> {
  const installs = await readInstallPause(worker, env);
  const administrator = installs === "paused" ? LINUX_UPDATE_ADMINISTRATOR_REMEDIES[installPolicy(STATE)] : undefined;
  const remedy = result.remedy ?? administrator;
  const failure = result.outcome === "ok" || result.outcome === "no-op" ? undefined
    : new CommandFailure(result.outcome, result.code ?? "OPERATION_UNKNOWN", result.message, remedy === undefined ? {} : { remedy });
  if (failure && presentation !== "json") throw failure;
  const lines = [result.message];
  if (!failure && administrator !== undefined) lines.push(PAUSED, `${administrator[0]!.toUpperCase()}${administrator.slice(1)}.`);
  else if (!failure && installs === "unknown") lines.push(PAUSE_UNREAD);
  writeResult(presentation, {
    command: "update", target: null, result: { kind: "update-package", mode, reading: reading.reading, message: result.message, installs },
    noOp: result.outcome === "no-op", failure,
  }, () => ({ sections: [{ blocks: [{ kind: "lines", lines }] }] }));
}

interface Started extends ReturnType<typeof attributed> {
  /** The start failed and left no run. `untouched`: the unit didn't run either, so the system may want a password for it. */
  readonly failed?: { readonly untouched: boolean };
}

/** Start one unit, or join it while it runs, and read the run it left. `asks` lets the system ask for a password in this terminal. */
function startUnit(rt: UpdaterRuntime, mode: PackageUpdateMode, worker: string, asks: boolean): Started {
  const owner = unitOwner(rt, worker, mode);
  if (owner === "other") throw notThisInstallation();
  if (owner === "unreadable") throw notStarted();
  const unit = unitState(rt, mode);
  if (unit === undefined) throw notStarted();
  const names = runNames();
  // An unread listing before a fresh start refuses with nothing started; while a run of this unit is already in progress, the
  // reading of that run is unknown, never a refusal.
  if (names === undefined && unit.activeState === "activating") return { reading: { reading: "unknown" }, runMode: mode };
  if (names === undefined) throw notStarted();
  // A run of this unit is already in progress: it is joined and reported, and nothing is started (v8 §9 B).
  const startExit = unit.activeState === "activating" ? 0
    : rt.spawn("systemctl", ["--system", ...(asks ? [] : ["--no-ask-password"]), "start", UNIT(mode)], rt.env, asks).status ?? -1;
  const observed = attributed(mode, { names, unit }, startExit, {
    runs: runsNow, unit: unitMode => unitState(rt, unitMode), pointers,
    wait: () => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000); },
  });
  const { reading } = observed.reading, denied = reading === "administrator-refused";
  const after = denied ? unitState(rt, mode) : reading === "unproven" ? startFailedQuietly(rt, mode, names, startExit) : undefined;
  return denied || after ? { ...observed, failed: { untouched: after !== undefined && after.invocationId === unit.invocationId } } : observed;
}

/**
 * Update through the system updater the desktop's Update button uses, and report the run it produced. A check starts the check unit;
 * an update starts the unit the machine's automatic-install setting picks, and none while the setting is unread. The selected unit's
 * own definition is read before any start, and a unit already running is joined rather than started. The first start asks for a
 * password only for the administrator unit. When another one didn't run at all and a person is at a terminal, the command starts the
 * check, or the administrator install, once more and lets the system ask there. Root is never asked, so for root one start is all
 * there is. The start's exit status is not the result: the run
 * record is, attributed by name, read with the pointers and the automatic-install setting. The run files and pointers use the same
 * bounded reader (update-linux-pointer.ts). Every systemctl read is bounded; one that fails before the start starts nothing. Nothing
 * is written, and none of the CLI's locks is taken.
 */
export async function updateThroughSystemUpdater(rt: UpdaterRuntime, request: "self" | "check", worker: string, presentation: Presentation): Promise<void> {
  let mode = request === "check" ? "check" : installMode(installPolicy(STATE));
  if (mode === undefined) throw settingUnread();
  let asked = mayPrompt(mode);
  let observed = startUnit(rt, mode, worker, asked);
  const root = process.getuid?.() === 0;
  if (observed.failed?.untouched && !root && !asked && presentation !== "json" && process.stdin.isTTY && process.stdout.isTTY) {
    rt.out(`The system didn't start the ${request === "check" ? "check" : "update"}. It may need an administrator's password.`);
    mode = request === "check" ? "check" : "admin-install";
    asked = true;
    observed = startUnit(rt, mode, worker, asked);
  }
  const { reading, file, runMode } = observed;
  const denied = reading.reading === "administrator-refused";
  if (observed.failed && (!denied || asked && presentation !== "json"))
    throw startFailed(failedRemedy(request, mode, root || !observed.failed.untouched ? "unit" : asked ? "administrator" : "terminal"), denied);
  await report(presentation, mode, reading, resultOf(reading, file, observed.pointers, runMode), worker, rt.env);
}

/**
 * The unit after a start that systemctl answered with a definite failure and that left nothing behind: no run file is new, and the
 * unit is not running. The worker writes its waiting record before it takes the lock, long before it installs, so with no new file
 * nothing was installed. A start that ended with no status (a signal) or a unit that runs anyway proves nothing, and stays unknown.
 */
function startFailedQuietly(rt: UpdaterRuntime, mode: PackageUpdateMode, before: readonly string[], startExit: number): UnitRead | undefined {
  if (!Number.isInteger(startExit) || startExit <= 0) return undefined;
  const after = runNames();
  if (after === undefined || after.some(name => !before.includes(name))) return undefined;
  const unit = unitState(rt, mode);
  return unit !== undefined && unit.activeState !== "activating" && unit.activeState !== "active" ? unit : undefined;
}
