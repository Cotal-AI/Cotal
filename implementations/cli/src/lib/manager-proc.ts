import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, fstatSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { DEFAULT_SERVER, openPrivateAppend, writePrivateRecord } from "@cotal-ai/core";
import { daemonArgv } from "./self-exec.js";
import { entryScript } from "../seed/paths.js";
import { resolveRuntimeSpace } from "./status.js";
import { cotalRoot } from "./paths.js";
import {
  assertManagerCanSpare, armManagerShutdownIntent, assertRecordIdentity, disarmManagerShutdownIntent,
  canonicalLocalProcessPath, commandIsCotalSupervisor, identityRecord, localProcessPath, parsePid, probeLiveness,
  readMeshRegistry, readPidfile, readProcessCommand, readProcessRecord, reclaimDeadPreUpgradeRecord,
  MANAGER_DELIVERY_AWARE_MARKER, MANAGER_LOGFILE, MANAGER_PIDFILE, MANAGER_SHUTDOWN_INTENT, MANAGER_SPARE_CAPABILITY,
  type CommandReader, type LivenessProbe, type LocalProcess, type LocalProcessContext, type ManagerSpareSeats, type ProcessIdentityRecord,
  type ProcessRecord, type ProcessRecordState, type SeatCap,
  parsePositiveIntegerFlag, seatCapText, verifyIdentityPin, writePidPair,
} from "@cotal-ai/workspace";
import { c } from "../ui.js";
import { stopLocalProcess } from "./local-process-stop.js";
import { listManagerSeatsForSpare, printLegacyManagerSpareUncertainty, printSparedAgents, type SpareSeatRow } from "./teardown-spare.js";
import { reportKeptStopSeatRecords } from "./held-seat-records.js";
import { seedBeforeLaunch } from "../seed/launch.js";
import { lastLoggedLine, type LogStart } from "./private-log.js";
import { withManagerName } from "./up-manager-name.js";
import { mappedManagerInstallScope } from "./update-manager-install-linux.js";
import { readSupervisorEnvironment, supervisorStateIsSeparate } from "./update-manager-state-linux.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The `--max-sessions` value a live `cotal supervise` argv is actually serving.
 *
 *  The manager reads that flag only at start. A refresh that records a different number while this
 *  process stays up is a durable lie: MeshEntry claims a ceiling the live plane is not enforcing.
 *  Absent from argv means the plane default of 64, not a recorded decision. */
export function maxSessionsFromSuperviseArgv(command: string): number | undefined {
  const tokens = command.trim().split(/\s+/);
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    let raw: string | undefined;
    if (token === "--max-sessions") raw = tokens[i + 1];
    else if (token.startsWith("--max-sessions=")) raw = token.slice("--max-sessions=".length);
    if (raw === undefined) continue;
    try {
      return parsePositiveIntegerFlag("--max-sessions", raw);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** True only when the live supervisor argv is proven to already be serving `requested`.
 *  An unreadable command line cannot prove that, so it is a refusal — persist would guess. */
export function liveManagerWouldApplyMaxSessions(command: string | undefined, requested: number): boolean {
  if (command === undefined) return false;
  return maxSessionsFromSuperviseArgv(command) === requested;
}

/** The space whose manager this folder's commands mean. Every helper below defaults to it, and the
 *  ones a caller reaches with an explicit `--space` take it as their last argument: the records are
 *  per-space now, so a helper that assumed the folder's space would answer about a sibling tenant's
 *  manager on a root that hosts more than one. Resolved from the folder's own RECORDS first: an open
 *  mesh has no account record to name its space, and answering with the default there is how a
 *  space-less read reports "absent" over a live manager. */
const folderSpace = (): string => resolveRuntimeSpace(process.cwd());
const ctx = (space: string): LocalProcessContext => ({ root: cotalRoot(), space });

/** The exact logfile the detached-manager writer opens. Exported so operator guidance names the
 *  writer-owned path instead of copying its filename template into command output. */
export const managerLogPath = (space: string, root: string = cotalRoot()): string =>
  canonicalLocalProcessPath(MANAGER_LOGFILE, { root, space });

/** The manager logfile as an operator-facing path relative to the selected mesh root. */
export const managerLogDisplayPath = (space: string, root: string = cotalRoot()): string =>
  relative(root, managerLogPath(space, root));

/** READ-resolving: also names a pre-segmentation `manager.pid` when that is what is on disk. */
const PID_PATH = (space: string = folderSpace(), root: string = cotalRoot()): string =>
  localProcessPath(MANAGER_PIDFILE, { root, space });
/** Sibling marker of `manager.pid`: written by THIS build's manager (which no longer hosts Plane-3 —
 *  the server-side delivery daemon does). Its presence beside a live `manager.pid` proves the manager is
 *  "delivery-aware" / non-hosting. A live `manager.pid` WITHOUT this marker is an OLD (pre-delivery-daemon)
 *  manager that still calls `startPlane3` — the delivery preflight stops it before the daemon binds, so an
 *  old hosting manager never double-binds `fanout`/`reader` against the new daemon. Per-space and
 *  READ-resolving, exactly like the pidfile it is a sibling of. */
const DELIVERY_AWARE_MARKER = (space: string = folderSpace(), root: string = cotalRoot()): string =>
  localProcessPath(MANAGER_DELIVERY_AWARE_MARKER, { root, space });

/** The seams a test injects. Production passes nothing and gets the real probe and command reader.
 *  Both modules take this object last, after the space (and root) the record is about. */
export interface RecordSeams {
  probe?: LivenessProbe;
  readCommand?: CommandReader;
}

/** A seams argument is either absent or this object. Anything else is a caller that put the
 *  wrong value in the last position, and reading it as "no seams" would hide that. */
export function recordSeams(seams: RecordSeams | undefined): RecordSeams {
  if (seams === undefined) return {};
  if (typeof seams !== "object" || seams === null || Array.isArray(seams))
    throw new TypeError("record seams must be an object with probe and readCommand");
  return seams;
}

/** The recorded manager, attributed by {@link readProcessRecord} to a `cotal supervise` process. */
export function managerRecordState(
  space: string = folderSpace(),
  root: string = cotalRoot(),
  seams: RecordSeams = {},
): ProcessRecord {
  const given = recordSeams(seams);
  return readProcessRecord(
    PID_PATH(space, root),
    commandIsCotalSupervisor,
    given.probe ?? probeLiveness,
    given.readCommand ?? readProcessCommand,
  );
}

/** {@link managerRecordState}'s verdict alone, for the callers that only branch on it. */
export function managerLiveness(
  space: string = folderSpace(),
  root: string = cotalRoot(),
  seams: RecordSeams = {},
): ProcessRecordState {
  return managerRecordState(space, root, seams).state;
}

/** One line describing what was found behind the record, for a caller that has to explain itself. */
export function describeManagerRecord(r: ProcessRecord): string {
  if (r.state === "absent") return "no manager pid recorded";
  if (r.state === "unattributable") return `the manager pidfile holds content that is not a pid`;
  const who = (r.state === "alive" || r.state === "foreign") && r.command !== undefined ? ` running \`${r.command}\`` : "";
  return `recorded manager pid ${String(r.pid)} is ${r.state}${who}`;
}

/** True only if the manager is PROVABLY running. `unknown` is not up, and neither is `foreign` — a
 *  live process that is not a manager answers no control plane. Callers that would ACT on that
 *  answer must use {@link managerRecordState} instead: this boolean cannot express the difference
 *  between "not running", "cannot tell" and "someone else's process", and acting on the difference
 *  is the whole point. */
export function managerUp(space: string = folderSpace(), root: string = cotalRoot()): boolean {
  return managerLiveness(space, root) === "alive";
}

/** Whether a live `cotal supervise` process that loaded this install may be serving `space`.
 *  A supervisor records its pid under whatever folder it was started from, so no one root's record
 *  can rule it out; the process table can. Replacing this install interrupts a supervisor only when
 *  one of its arguments resolves to this process's own CLI entry. A node binary, a loader, and any
 *  other absolute argument are not that entry. A foreign user counts only with a proven same entry.
 *  On Linux, a validated native mapping can identify a renamed installation. An unresolved entry
 *  with no installation evidence refuses unless the supervisor's state is separate.
 *  One whose argv names no space serves what its
 *  environment or folder selects: a service unit sets `COTAL_SPACE` and passes no `--space`, so that
 *  variable names the space it serves, and one it reads for another space is not a manager of this one.
 *  A supervisor whose environment cannot be read or names no space counts, and a process table that
 *  cannot be listed proves nothing. */
export function supervisorMayServe(space: string, installedEntry?: string): boolean {
  if (process.platform === "win32") return windowsSupervisorMayServe(space, installedEntry);
  let lines: string[];
  if (process.platform === "linux") {
    lines = readdirSync("/proc").filter(name => /^\d+$/.test(name)).flatMap(name => {
      try {
        const command = readFileSync(`/proc/${name}/cmdline`, "utf8").replaceAll("\0", " ");
        if (!commandIsCotalSupervisor(command)) return [];
        return [`${name} ${supervisorProcessUid(Number(name))} ${command}`];
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ESRCH") return [];
        throw error;
      }
    });
  } else {
    const ps = spawnSync("ps", ["-A", "-ww", "-o", "pid=,uid=,args="], { encoding: "utf8", windowsHide: true });
    if (ps.error || ps.status !== 0) throw new Error("local Manager continuity cannot be established: the process table could not be listed; restore process inspection before retrying");
    lines = ps.stdout.split("\n");
  }
  const entry = installedEntry === undefined ? thisCliEntry() : realpathSync(installedEntry);
  return lines.some((line) => {
    const row = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!row || !commandIsCotalSupervisor(row[3]!)) return false;
    const pid = Number(row[1]), uid = Number(row[2]), command = row[3]!;
    const named = /(?:^|\s)--space(?:=|\s+)(\S+)/.exec(command)?.[1];
    if (named !== undefined && named !== space) return false;
    let argv: string | string[] = command;
    const pin = process.platform === "linux" ? identityRecord(pid) : undefined;
    if (process.platform === "linux") {
      // ps flattens argv, so a path containing spaces must come from the kernel's boundaries.
      try { argv = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0"); }
      catch { argv = []; }
    }
    const scope = supervisorInstallScope(pid, uid, argv, entry);
    if (scope === "foreign") return false;
    const selected = named ?? environmentSpace(pid);
    if (selected !== undefined && selected !== space) return false;
    if (scope === "unknown" && pin && entry && Array.isArray(argv)) {
      const mapped = mappedManagerInstallScope(pin, argv, entry);
      if (mapped !== "unknown") return mapped === "local";
      try {
        const registry = readMeshRegistry();
        const cwd = readlinkSync(`/proc/${pid}/cwd`);
        const env = readSupervisorEnvironment(pid);
        if (!registry.unusable.length && supervisorStateIsSeparate(pin, uid, argv, cwd, env, entry, registry.entries.map(row => row.root))) return false;
      } catch { /* An incomplete read leaves custody unresolved. */ }
    }
    if (scope === "unknown") throw new Error(`local Manager continuity cannot be established: supervise pid ${pid}, user ${uid} has no proven CLI entry for this installation; inspect this process, then stop it through its original host or run \`kill -TERM ${pid}\` as user ${uid} before retrying; no Manager instance was guessed`);
    return true;
  });
}

/** The verb of a Manager the machine daemon hosts. The shared supervisor matcher leaves it out on purpose: its other callers stop
 *  or refuse by it. Only this listing of what may hold custody counts it, as the Linux census does by hand. */
const hostedManagerVerb = (word: string): boolean => word === "__machine-manager";

const CUSTODIAN_START = "manager-custodian-start-win32.js";
const LAUNCHER_PREFIX = "Object.defineProperty(globalThis, Symbol.for('cotal.execution.identity'), {value:Object.freeze(";

/** Which installation the Manager launcher at `file` loaded, from what the daemon wrote into it. The launcher is read as text and never
 *  run. It counts only when it sits in `<home>/daemon/mr/<24 hex>`, is named `manager-<24 hex>.mjs` with the first 24 hex of the sha256 of
 *  its own text (as the daemon names it), and its frozen identity names a CLI entry. Anything else proves nothing. */
function launcherScope(file: string, entry: string | undefined): "local" | "foreign" | "unknown" {
  const name = /^manager-([0-9a-f]{24})\.mjs$/.exec(basename(file))?.[1];
  const folder = dirname(file);
  if (!name || entry === undefined || !/^[0-9a-f]{24}$/.test(basename(folder)) || basename(dirname(folder)) !== "mr") return "unknown";
  try {
    const text = readFileSync(file, "utf8");
    if (createHash("sha256").update(text).digest("hex").slice(0, 24) !== name || !text.startsWith(LAUNCHER_PREFIX)) return "unknown";
    const end = text.indexOf(")});\n", LAUNCHER_PREFIX.length);
    if (end < 0) return "unknown";
    const logical = (JSON.parse(text.slice(LAUNCHER_PREFIX.length, end)) as { logicalEntry?: unknown } | null)?.logicalEntry;
    if (typeof logical !== "string" || !isAbsolute(logical)) return "unknown";
    const resolved = realpathSync.native(logical);
    return resolved === realpathSync.native(entry) ? "local" : isCliEntry(resolved) ? "foreign" : "unknown";
  } catch { return "unknown"; }
}

/** The installation a Windows Manager command line belongs to. The service hosts a Manager from a launcher in its runtime store, not
 *  from `cotal.js`, so when no word is a CLI entry the launcher's own identity decides. */
function windowsInstallScope(pid: number, words: readonly string[], entry: string | undefined): "local" | "foreign" | "unknown" {
  const plain = supervisorInstallScope(pid, 0, words, entry);
  if (plain !== "unknown") return plain;
  let foreign = false;
  for (const word of words) {
    if (!isAbsolute(word)) continue;
    const scope = launcherScope(word, entry);
    if (scope === "local") return "local";
    if (scope === "foreign") foreign = true;
  }
  return foreign ? "foreign" : "unknown";
}

/** The installation a custodian start script belongs to: the script beside this installation's entry, or one in a retained runtime
 *  whose launchers name it. A custodian runs before its Manager exists and its command line names no space. */
function custodianScope(script: string, entry: string | undefined): "local" | "foreign" | "unknown" {
  let resolved: string;
  try { resolved = realpathSync.native(script); } catch { return "unknown"; }
  try { if (entry !== undefined && resolved === realpathSync.native(join(dirname(entry), "daemon", CUSTODIAN_START))) return "local"; } catch { /* no script beside this entry */ }
  const retained = join(dirname(resolved), "..", "..", "..");
  let launchers: string[] = [];
  try { launchers = readdirSync(retained).filter(name => /^manager-[0-9a-f]{24}\.mjs$/.test(name)).map(name => join(retained, name)); } catch { /* not a retained runtime */ }
  const scopes = launchers.map(file => launcherScope(file, entry));
  if (scopes.includes("local")) return "local";
  if (scopes.includes("foreign")) return "foreign";
  // A retained runtime with no launcher to read is not proof of anything; only a plain installation's own script says it is another one.
  if (basename(dirname(retained)) === "mr") return "unknown";
  return isCliEntry(join(dirname(resolved), "..", "cotal.js")) ? "foreign" : "unknown";
}

function windowsSupervisorMayServe(space: string, installedEntry?: string): boolean {
  const shell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const script = "$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = [Text.Encoding]::UTF8; " +
    "ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_Process -Property ProcessId,Name,CommandLine | Select-Object ProcessId,Name,CommandLine)";
  // Windows PowerShell starts slowly on a busy computer, and an update usually runs on one, so the limit leaves
  // room for that. The listing itself takes a fraction of a second on an idle computer.
  const result = spawnSync(shell, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
    encoding: "utf8", timeout: 60_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true,
  });
  const inspect = 'Check Windows process inspection with `powershell.exe -NoProfile -Command "Get-CimInstance Win32_Process"`.';
  const failed = () => new Error(`local Manager continuity cannot be established: Windows process inspection could not list the process table. ${inspect}`);
  if (result.error || result.status !== 0) throw failed();
  let rows: { ProcessId: number; Name: string; CommandLine: string | null }[];
  try { rows = JSON.parse(result.stdout); } catch { throw failed(); }
  if (!Array.isArray(rows) || !rows.some(row => row?.ProcessId === process.pid && row.CommandLine)) throw failed();
  const entry = installedEntry === undefined ? thisCliEntry() : realpathSync(installedEntry);
  return rows.some(row => {
    const { ProcessId: pid, Name: name, CommandLine: command } = row;
    if (pid === process.pid) return false;
    if (typeof command !== "string" || !command) {
      if (["node.exe", "cotal.exe", basename(process.execPath).toLowerCase()].includes(name.toLowerCase()))
        throw new Error(`local Manager continuity cannot be established: Windows process ${pid} has no readable command line. ${inspect}`);
      return false;
    }
    const argv = [...command.matchAll(/"([^"]*)"|([^\s"]+)/g)].map(match => match[1] ?? match[2]!);
    const subcommand = argv.findIndex(word => commandIsCotalSupervisor(word) || hostedManagerVerb(word) || (isAbsolute(word) && basename(word) === CUSTODIAN_START));
    if (subcommand < 1) return false;
    if (basename(argv[subcommand]!) === CUSTODIAN_START) {
      const owner = custodianScope(argv[subcommand]!, entry);
      if (owner === "foreign") return false;
      if (owner === "unknown") throw new Error(`local Manager continuity cannot be established: Windows process ${pid} starts a Manager and has no proven CLI entry. Inspect it and stop it through its original host before retrying.`);
      return true;
    }
    const named = argv.slice(subcommand + 1).flatMap((word, index) => word === "--space" ? [argv[subcommand + index + 2]] :
      word.startsWith("--space=") ? [word.slice("--space=".length)] : []);
    if (named.length > 0 && named.every(value => value && value !== space)) return false;
    const scope = windowsInstallScope(pid, argv.slice(0, subcommand), entry);
    if (scope === "foreign") return false;
    if (scope === "unknown") throw new Error(`local Manager continuity cannot be established: Windows process ${pid} has no proven CLI entry. Inspect it and stop it through its original host before retrying.`);
    return true;
  });
}

/** This process's CLI entry, or undefined when that file cannot be resolved. Without it the scan
 *  cannot tell installs apart, so every supervisor of the space still counts. */
function thisCliEntry(): string | undefined {
  try {
    return realpathSync(entryScript());
  } catch {
    return undefined;
  }
}

/** Attribute a supervisor using its absolute entry, numeric owner and mount namespace.
 * A different namespace alone cannot exclude a bind-mounted installation. */
export function supervisorInstallScope(pid: number, uid: number, command: string | readonly string[], entry: string | undefined): "local" | "foreign" | "unknown" {
  let other = false;
  for (const word of typeof command === "string" ? command.trim().split(/\s+/) : command) {
    if (!isAbsolute(word)) continue;
    let resolved: string;
    try {
      resolved = realpathSync(word);
    } catch {
      continue;
    }
    if (resolved === entry) return "local";
    if (isCliEntry(resolved)) other = true;
  }
  // A sudo supervisor can load this user's installation. UID alone cannot exclude that case.
  if (process.getuid && uid !== process.getuid()) return "foreign";
  if (other) return "foreign";
  if (process.platform === "linux") {
    try {
      if (readlinkSync(`/proc/${pid}/ns/mnt`) !== readlinkSync("/proc/self/ns/mnt")) return "foreign";
    } catch { /* An unreadable namespace is not proof of another installation. */ }
  }
  return "unknown";
}

/** The kernel-reported effective UID, unlike proc directory ownership which changes with dumpability. */
export function supervisorProcessUid(pid: number): number {
  const value = /^Uid:\s+\d+\s+(\d+)\s+/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1];
  if (value === undefined) throw new Error(`cannot read numeric user for supervise pid ${pid}`);
  return Number(value);
}

/** Whether `path` is a CLI entry file: `cotal.js` under a package declaring that bin, or `cotal.ts`
 *  under the checkout package that ships `bin/cotal.ts`. A node binary and a loader are neither. */
export function isCliEntry(path: string): boolean {
  const name = basename(path);
  if (name !== "cotal.js" && name !== "cotal.ts") return false;
  for (let dir = dirname(path); ; dir = dirname(dir)) {
    let pkg: { name?: unknown; bin?: { cotal?: unknown } | string };
    try {
      pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as typeof pkg;
    } catch {
      if (dirname(dir) === dir) return false;
      continue;
    }
    if (name === "cotal.ts") {
      if (pkg.name === "cotal-monorepo" && path === join(dir, "bin", "cotal.ts")) return true;
      if (dirname(dir) === dir) return false;
      continue;
    }
    const bin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.cotal;
    return typeof bin === "string" && basename(bin) === name;
  }
}

/** The `COTAL_SPACE` a process was started with, read from its environment; undefined when the
 *  environment is unreadable (another user's process, or no procfs) or names no space. */
function environmentSpace(pid: number): string | undefined {
  let environ: string;
  try {
    environ = readFileSync(`/proc/${pid}/environ`, "latin1");
  } catch {
    return undefined;
  }
  for (const entry of environ.split("\0")) {
    if (entry.startsWith("COTAL_SPACE=")) return entry.slice("COTAL_SPACE=".length) || undefined;
  }
  return undefined;
}



/** True if the manager at `pid` carries a delivery-aware marker BOUND to it (i.e. it's THIS build,
 *  non-hosting). `pid` comes from the caller's own record read: the manager removes its record on exit
 *  and a start replaces it, so reading the pidfile again here would answer about a different process
 *  than the one the caller judged. Fail-closed: the marker stores the pid it was written for, and a
 *  stale marker left by a crash, a mismatch, or an unparseable file all read as NOT delivery-aware, so
 *  a live old hosting manager can't be mistaken for non-hosting and the delivery preflight stops it. */
export function managerHasDeliveryMarker(pid: number, space: string = folderSpace(), root: string = cotalRoot()): boolean {
  let markerPid: number;
  try {
    markerPid = Number(readFileSync(DELIVERY_AWARE_MARKER(space, root), "utf8").trim());
  } catch (e) {
    // A manager removes its marker on exit, so it can be gone by the time it is read.
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw e;
  }
  return markerPid === pid;
}

/** Start the control-plane manager detached (pid in `.cotal/manager.<spaceKey>.pid`, output to
 *  `.cotal/manager.<spaceKey>.log`), stopped by `cotal down`. Re-execs this same CLI's hidden
 *  `__daemon-manager`, the same entry as `supervise`, which the composed `cotal` binary registers;
 *  `process.execArgv` carries the tsx loader in dev and is empty in prod, and the daemon runs under
 *  the daemon node flags ({@link daemonArgv}). Its
 *  auto runtime resolves to pty when detached, which answers the control plane
 *  (`cotal_spawn`/`despawn`/`purge`/`persona`) with no tmux/cmux needed. */
export type ManagerStartOpts = {
  space?: string;
  server?: string;
  spawn?: string[];
  launch?: string;
  runtime?: string;
  attachHost?: string;
  resumeAttempt?: string;
  /** The protected commit-token handoff file: path and digest only. A new launch
   *  never passes the token itself on argv. */
  resumeCommit?: { path: string; sha256: string };
  wsPort?: number;
  /** Live-session ceiling forwarded as `supervise --max-sessions`. */
  maxSessions?: number;
  managerName?: string;
  managerSeatCap?: SeatCap;
  managerMaxAgents?: number;
};

export function startManagerDetached(
  o: ManagerStartOpts = {},
  onLogStart?: (start: LogStart) => void,
): number {
  const space = o.space ?? folderSpace();
  // BEFORE ANY RECORD OR LOG IS TOUCHED. `selfArgv` refuses when this process was not started from
  // the `cotal` entry (#1629), and a refusal must leave the root exactly as it found it. Computed after
  // the reclaim below, a refused start deleted dead pre-upgrade records; computed after the log open,
  // it created a manager log and leaked its descriptor.
  //
  // Then clear a provably dead PRE-UPGRADE record before claiming the canonical slot, so an upgraded
  // root does not end up holding both names and failing every later read as ambiguous. It refuses
  // (throws) on a live or unattributable one rather than orphaning the daemon behind it.
  const [node, ...self] = daemonArgv();
  reclaimDeadPreUpgradeRecord(MANAGER_PIDFILE, ctx(space));
  reclaimDeadPreUpgradeRecord(MANAGER_DELIVERY_AWARE_MARKER, ctx(space));
  const logPath = managerLogPath(space);
  // 0600: the manager prints its console URL here, and that URL carries the console token — a
  // standing credential for every agent's terminal on this mesh, at rest for the life of the file.
  // `.cotal` is already 0700, so this is defence in depth rather than the boundary, but a log the
  // group/world can read is a needless second copy of that credential. The open never follows a
  // symlink, so a planted link cannot receive the URL or have its target re-moded, and an earlier
  // version's 0644 log is set to 0600 through the descriptor.
  const fd = openPrivateAppend(logPath);
  const args = [
    ...self,
    "__daemon-manager",
    "--space",
    space,
    "--server",
    o.server ?? DEFAULT_SERVER,
    ...(o.runtime ? ["--runtime", o.runtime] : []),
    // The address the broker was bound to. Passing it is what makes `cotal attach` reach this
    // manager from another machine; omitted, the endpoint stays loopback-only, so terminal exposure
    // never happens as a side effect of anything but an operator binding the mesh somewhere reachable.
    ...(o.attachHost ? ["--console-host", o.attachHost] : []),
    ...(o.spawn?.length ? ["--spawn", o.spawn.join(",")] : []),
    // A resolved mesh-manifest launch spec (cotal up -f): the manager materializes + boots each agent.
    ...(o.launch ? ["--launch", o.launch] : []),
    ...(o.resumeAttempt ? ["--resume-attempt", o.resumeAttempt] : []),
    ...(o.resumeCommit ? ["--resume-commit-file", o.resumeCommit.path, "--resume-commit-sha256", o.resumeCommit.sha256] : []),
    // P2 item 6: the broker ws listener port (loopback) for the console session client's wsUrl.
    ...(o.wsPort !== undefined ? ["--ws-port", String(o.wsPort)] : []),
    ...(o.maxSessions !== undefined ? ["--max-sessions", String(o.maxSessions)] : []),
    ...(o.managerSeatCap !== undefined ? ["--seat-cap", seatCapText(o.managerSeatCap)] : []),
    ...(o.managerMaxAgents !== undefined ? ["--max-agents", String(o.managerMaxAgents)] : []),
  ];
  // This is an INTERNAL child re-exec: the `up`/`spawn` that reached here already ran the first-run
  // connector seed, so the manager skips it on boot (a direct `cotal supervise` still seeds).
  let child: ReturnType<typeof spawn>;
  try {
    if (onLogStart) {
      const info = fstatSync(fd);
      onLogStart({ offset: info.size, dev: info.dev, ino: info.ino });
    }
    child = spawn(node, args, { detached: true, stdio: ["ignore", fd, fd], env: { ...process.env, COTAL_SKIP_CONNECTOR_SEED: "1" }, windowsHide: true });
  } finally { closeSync(fd); }
  child.unref();
  // CANONICAL path, never a pre-upgrade one: a start that kept writing the root-scoped name would
  // keep minting the very records this change ends.
  const pidPath = canonicalLocalProcessPath(MANAGER_PIDFILE, ctx(space));
  const pid = child.pid;
  if (!pid) throw new Error("manager spawned with no pid");
  // #969/#1238: publish the pair by rename (pidfile + sibling start-token pin), so a crash never
  // leaves a torn pairing; a platform that cannot produce a start token still gets the legacy shape.
  writePidPair(pidPath, pid);
  // Mark this manager as delivery-aware (non-hosting) so the delivery preflight can tell it apart from
  // an old Plane-3-hosting manager. Written next to the pid, removed by `down` or clearManagerArtifacts.
  // Owner-private, and never through a symlink at the marker name.
  writePrivateRecord(canonicalLocalProcessPath(MANAGER_DELIVERY_AWARE_MARKER, ctx(space)), String(pid));
  return pid;
}

/** Refuse to stand a manager up OVER a record we cannot read or attribute.
 *
 *  Exported because `ensureManager` is not the only path that starts one: `cotal spawn -f` calls
 *  `startManagerDetached` directly after its own lease checks, and so skipped this entirely. A lease
 *  says nobody is ANSWERING; it does not say the recorded pid is dead. Overwriting an unknown or
 *  unattributable record is the same defect as deleting it, reached through a different verb, which
 *  is the third time that shape has appeared in this change. Any future starter calls this first. */
export function assertManagerRecordReplaceable(
  space: string = folderSpace(),
  root: string = cotalRoot(),
  seams: RecordSeams = {},
): void {
  const record = managerRecordState(space, root, seams);
  if (record.state === "absent") return;
  const state = record.state;
  // The record this is about, named in full: on a root that hosts two spaces "the manager pidfile"
  // is not a location an operator can act on, and on an un-upgraded one it is not even this name.
  const p = record.path;
  // A FOREIGN record is replaceable, and saying what was found is the point of allowing it. The pid
  // is alive, so `probeLiveness` alone would have called this a healthy manager and every start
  // path would have skipped forever; it is provably not a manager, so nothing is orphaned by
  // writing over it. Announced rather than silent: a recycled pid means the record outlived its
  // process, and an operator who never hears that will meet it again.
  if (state === "foreign")
    console.error(
      `! ${describeManagerRecord(record)} - that is not a manager, so the record is stale (its process exited and the pid was reused). Replacing it.`,
    );
  if (state === "unattributable")
    throw new Error(
      `the manager pidfile at ${p} holds content that is not a pid (${JSON.stringify(record.content)}).\n` +
        `Refusing to start a manager over it: that record may front a live process nobody can identify, and overwriting it would orphan the process while reporting a healthy control plane.\n` +
        `NEXT: find and stop that process, then remove \`${p}\` by hand.`,
    );
  if (state === "unknown")
    throw new Error(
      `the recorded manager pid (${record.pid}) cannot be attributed: the kernel answered neither "running" nor "no such process" (a seccomp filter or LSM policy does this inside some sandboxes).\n` +
        `Refusing to start a manager over it: it may still be running and bound to the control plane.\n` +
        `NEXT: verify with \`ps -p <pid>\`. If it is gone, remove \`${p}\` and re-run.`,
    );
}

/** Wait for the manager this process just started to come up. The manager publishes its spare
 *  capability only after `start()` returns, bound to its own process identity, so only a capability
 *  for the started identity proves that process came up. A concurrent `supervise` that takes over the
 *  record publishes its own capability, which says nothing about the started process, so losing the
 *  record refuses. No deadline: the manager bounds its own boot waits (the delivery-admin one alone
 *  runs to a minute), so a deadline here could only misreport a slow boot. */
async function awaitManagerUp(space: string, started: ProcessIdentityRecord | { pid: number }, logStart?: LogStart): Promise<void> {
  const manager = `the manager started for space "${space}" (pid ${started.pid})`;
  if (!("token" in started))
    throw new Error(`cannot read the start identity of ${manager}, so its readiness cannot be told apart from another manager's. Its log is ${managerLogPath(space)}`);
  for (;;) {
    try {
      assertManagerCanSpare(ctx(space), undefined, started);
      return;
    } catch {
      // Not published for the started process yet, or the record names another one: decided below.
    }
    const identity = assertRecordIdentity(started).kind;
    if (identity === "gone" || identity === "mismatch") {
      const recorded = parsePid(readPidfile(PID_PATH(space)) ?? "");
      const reason = logStart && (recorded === undefined || recorded === started.pid)
        ? lastLoggedLine(managerLogPath(space), logStart.offset, logStart) : undefined;
      throw new Error(`${manager} exited before it came up.${reason ? `\n${reason}` : ""}\nIt logged its reason to ${managerLogPath(space)}`);
    }
    if (parsePid(readPidfile(PID_PATH(space)) ?? "") !== started.pid)
      throw new Error(`${manager} lost ${PID_PATH(space)} to another process before it came up, so it is not the manager serving the space. Its log is ${managerLogPath(space)}`);
    await sleep(200);
  }
}

/** Make the control plane available: reuse a manager already running for this folder, else start
 *  one detached and wait for it to come up, throwing when it exits or loses its record first.
 *  Best-effort — callers treat it as non-fatal. A caller that needs THE manager to carry a
 *  runtime/launch spec (`up -f`) must stop any leftover manager first — a reused one is taken as-is. */
export async function ensureManager(
  o: ManagerStartOpts = {},
  seams: RecordSeams = {},
): Promise<{ running: boolean; started: boolean; pid?: number }> {
  const space = o.space ?? folderSpace();
  const root = cotalRoot();
  const state = managerLiveness(space, root, seams);
  if (state === "alive") return { running: true, started: false };
  assertManagerRecordReplaceable(space, root, seams); // refuses on unknown / unattributable, reports foreign
  await seedBeforeLaunch();
  return withManagerName({ root, space }, o.managerName, async () => {
    let logStart: LogStart | undefined;
    const pid = startManagerDetached(o, (start) => { logStart = start; });
    await awaitManagerUp(space, identityRecord(pid), logStart);
    return { running: true, started: true, pid };
  });
}

/** A signal, injectable for the same reason the probe is: `EPERM` from `kill` is producible only by
 *  another user's process or by kernel policy, so the branch that handles it is otherwise unreachable
 *  from a test. Production passes nothing. */
export type SignalFn = (pid: number, signal: NodeJS.Signals) => void;

/** The manager as `cotal down` registers it: its pidfile, and the records that die with its process. */
export const MANAGER_PROCESS = {
  kind: "local-process",
  name: "manager",
  label: "manager",
  order: 10,
  pidFile: MANAGER_PIDFILE,
  cooperativeStop: true,
  artifacts: [MANAGER_DELIVERY_AWARE_MARKER, MANAGER_SHUTDOWN_INTENT, MANAGER_SPARE_CAPABILITY],
  isOwnCommand: commandIsCotalSupervisor,
} satisfies LocalProcess;

/** Stop the space's manager. This is the one manager stop: `cotal down`, every `cotal up` teardown and
 *  the delivery cutover preflight run it, so each holds the stop reservation, refuses a concurrent stop,
 *  and escalates a wedged manager to SIGKILL. A default stop signals only a manager that published the
 *  capability to spare its managed agents, and reports the agents it left; `withAgents` arms their reap
 *  instead. `pid` binds the stop to the manager the caller judged: a record a successor published since
 *  is left whole and the stop returns false. Throws, with the records kept, when the stop is refused or
 *  the death is not confirmed. The artifacts stay: `down` removes them only after every selected
 *  component stopped, and every other caller through {@link clearManagerArtifacts}. */
export async function stopManager(
  space: string = folderSpace(),
  { withAgents = false, pid, root = cotalRoot(), onRetired }: { withAgents?: boolean; pid?: number; root?: string; onRetired?: () => void } = {},
): Promise<boolean> {
  const context = { root, space };
  const seats = withAgents && existsSync(PID_PATH(space, root))
    ? await listManagerSeatsForSpare(context, true).catch(() => undefined) : undefined;
  let spared: SpareSeatRow[] | undefined;
  let spareSeats: ManagerSpareSeats | undefined;
  let legacyManagerSpareUnverified = false;
  if (!withAgents) {
    const pin = verifyIdentityPin(PID_PATH(space, root));
    if (pin.kind === "legacy") legacyManagerSpareUnverified = true;
    else if (pin.kind === "match") spared = await listManagerSeatsForSpare(context);
  }
  const found = await stopLocalProcess(MANAGER_PROCESS, context, {
    pid,
    beforeSignal: (attempt) => {
      if (attempt.target.token === undefined) {
        // Upgrade compatibility follows the shared identity contract: a live pre-pin record
        // is signalled after the warning emitted by stopLocalProcess. A default stop cannot verify
        // the newer spare capability. Destructive down uses the helper's reduced-guarantee
        // pid + reservation-inode handoff. A present pin still takes the fully identity-bound
        // paths below, and a mismatching pin was already refused before this hook.
        if (!withAgents)
          console.error(c.dim("could not verify that this legacy manager can spare its managed agents; signalling it for upgrade compatibility"));
      }
      if (withAgents) armManagerShutdownIntent(context, attempt);
      else if (attempt.target.token !== undefined) spareSeats = assertManagerCanSpare(context, undefined, attempt.target);
    },
    // Disarmed by the attempt that armed it, inside its reservation: a stop refused the reservation
    // never reaches this, so it cannot remove the intent of the stop that holds it.
    afterFailedSignal: withAgents ? () => disarmManagerShutdownIntent(context) : undefined,
    afterExit: withAgents ? () => {
      // The manager claims the intent to select the policy and drops its pid record only after
      // shutdown succeeds. The CLI's cleanup of a forced or failed stop is not that evidence.
      if (readPidfile(PID_PATH(space, root)) === undefined && !existsSync(localProcessPath(MANAGER_SHUTDOWN_INTENT, context))) {
        reportKeptStopSeatRecords(context, seats ?? []);
        onRetired?.();
      }
    } : undefined,
  });
  if (!found) return false;
  if (legacyManagerSpareUnverified) printLegacyManagerSpareUncertainty();
  else if (spared) printSparedAgents(spared, spareSeats);
  return found;
}

/** Remove the records that die with the space's manager process, once a stop outside `down` returned. */
export function clearManagerArtifacts(space: string, root: string = cotalRoot()): void {
  for (const artifact of MANAGER_PROCESS.artifacts) rmSync(localProcessPath(artifact, { root, space }), { force: true });
}
