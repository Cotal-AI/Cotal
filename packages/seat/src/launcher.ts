import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { discardSeatArtifacts } from "./artifacts.js";
import { assertSeatId, capabilityToken, exitPath, failedLaunchPath, processStartToken, processStatFields, readFailedLaunch, recordPath, seatId, socketPath, writeFailedLaunch, writePrivate, type SeatRecord, readRecord } from "./record.js";
import { unattendedMs, assertSocketPathFits, unsupportedTransport } from "./protocol.js";
import { assignmentOf } from "./controller-fence.js";
import { assertUserManager, awaitOwnedScopeEnd, launchingUserService, scopeOccurrence, seatScopeName, spawnInScope, type ScopeOccurrence } from "./scope.js";

export interface SeatLaunchSpec {
  command: string;
  args: string[];
  env?: Record<string, string>;
  confirm?: string;
  confirmBefore?: readonly import("./startup-confirm.js").StartupReply[];
  confirmReady?: readonly string[];
  confirmBlockers?: readonly import("./startup-confirm.js").StartupBlocker[];
  confirmNotice?: string;
  /** The launch's private temporary directories, recorded on the seat record (see SeatRecord). */
  artifacts?: string[];
}

export interface LaunchSeatOpts {
  root: string;
  name: string;
  spec: SeatLaunchSpec;
  cwd: string;
  /** A custody id the caller minted BEFORE this launch, so a durable record of the seat can exist
   *  before its processes do. Omitted mints one here, as before. It names a directory under
   *  `root`, so it must carry the seat-id shape and must not already hold a record. */
  id?: string;
  /** The space and Manager instance this seat is launched for, both or neither. A custodian
   *  launched without them serves only a protocol v1 controller. */
  space?: string;
  managerInstanceId?: string;
  /** The user service the caller placed this launch by, when it chose a scope for it. The launcher
   *  reads its own placement again and refuses before any process exists unless it runs in that
   *  service, so a launch chosen scoped never starts unscoped. Omitted keeps the launcher's own
   *  choice. */
  userService?: string;
}

function packageRoot(): string {
  return dirname(dirname(fileURLToPath(import.meta.url)));
}

/** Always the compiled entry. tsx loading `src/` must not spawn a missing `src/custodian.js`. */
function custodianEntry(): string {
  const path = join(packageRoot(), "dist", "custodian.js");
  if (!existsSync(path)) throw new Error(`custodian entry missing at ${path}; build @cotal-ai/seat first`);
  return path;
}

/**
 * The RUN this launch belongs to, as an argv marker a census can read straight out of
 * `/proc/<pid>/cmdline` (#1648).
 *
 * Orphan custodians carried the worktree path only as their cwd, so finding them meant walking
 * `/proc/*\/cwd`, which needs the right uid for every pid on the box and cannot say WHICH run left
 * one behind. `COTAL_RUN` names the run when a caller sets it (a suite runner, a CI job); otherwise
 * the launching process's own pid names it, which is still enough to tell one run's orphans from
 * another's. It goes on ARGV, not only in the environment: `/proc/<pid>/cmdline` is world-readable
 * while `/proc/<pid>/environ` is readable by the owner alone, so argv is the half a census can rely
 * on. It carries no secret: the launch JSON (token, provider keys) still arrives on stdin.
 */
export const RUN_MARKER_FLAG = "--cotal-run";

/** This process's parent, from `/proc/<pid>/stat` field 4. Undefined when the pid is gone. */
function parentOf(pid: number): number | undefined {
  const ppid = Number(processStatFields(pid)?.[1]);
  return Number.isSafeInteger(ppid) && ppid > 1 ? ppid : undefined;
}

/**
 * `COTAL_RUN` as the nearest ancestor set it, when this process no longer has it.
 *
 * A suite that builds a child environment scrubs every `COTAL_` key, which is the correct rule for
 * connection material and takes `COTAL_RUN` with it. The run is then invisible to the launcher, the
 * marker degrades to this process's pid, and the runner's census cannot attribute the custodian to
 * the run that started it. Measured: a child spawned through that scrub reported
 * `child_saw_COTAL_RUN: null` and `claimed_by_run_census: false`.
 *
 * The environment of an ancestor still has it, because the scrub copies rather than edits the
 * parent. `/proc/<pid>/environ` is readable by its owner, and every process in this chain belongs to
 * the same uid, so a short walk recovers the run without weakening the scrub or asking every suite
 * to remember an exception. Bounded to 16 hops so a pathological chain cannot spin, and it stops at
 * pid 1, which owns no run.
 */
function inheritedRun(startPid: number): string | undefined {
  let pid = parentOf(startPid);
  for (let hop = 0; hop < 16 && pid !== undefined; hop++) {
    try {
      const entry = readFileSync(`/proc/${pid}/environ`, "utf8")
        .split("\0")
        .find((s) => s.startsWith("COTAL_RUN="));
      const value = entry?.slice("COTAL_RUN=".length).trim();
      if (value) return value;
    } catch {
      // Not ours to read, or it exited mid-walk. Keep climbing: a readable ancestor may be further up.
    }
    pid = parentOf(pid);
  }
  return undefined;
}

export function runMarker(env: NodeJS.ProcessEnv = process.env, pid: number = process.pid): string {
  const named = env.COTAL_RUN?.trim() ?? (env === process.env ? inheritedRun(pid) : undefined);
  // Newlines and spaces would split one marker into two argv-looking tokens in a census.
  return named ? named.replace(/\s+/g, "_") : `pid-${pid}`;
}

/** The run marker carried by a live custodian, read back from its argv. Undefined when that pid is
 *  not a custodian started with one. This is the read side of {@link runMarker}: the census a
 *  reaper takes is this call over the pids it is considering. */
export function runMarkerOf(pid: number): string | undefined {
  let cmdline: string;
  try {
    cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8");
  } catch {
    return undefined;
  }
  const argv = cmdline.split("\0").filter((s) => s.length > 0);
  const at = argv.indexOf(RUN_MARKER_FLAG);
  if (at < 0) return undefined;
  return argv[at + 1];
}

function pidLive(pid: number | undefined): boolean {
  if (typeof pid !== "number" || pid <= 0) return false;
  const state = processStatFields(pid)?.[0];
  return state !== undefined && state !== "Z";
}

export function launchSeat(opts: LaunchSeatOpts): SeatRecord {
  // The launch's artifacts were written under THIS process's temp dir. The custodian's environment
  // is scrubbed, so it is told the root rather than reading its own.
  const artifactRoot = resolve(tmpdir());
  let started: ReturnType<typeof startCustodian>;
  try {
    started = startCustodian(opts, artifactRoot);
  } catch (e) {
    // Every throw in there comes before any process exists, so no child will read the files.
    discardSeatArtifacts(opts.spec.artifacts, artifactRoot);
    throw e;
  }
  // A throw from here on proves nothing about the child, which the custodian may have started. Its
  // files are the custodian's to remove once it sees that child exit.
  const { child, launchFd, launchPath, recPath, logPath, scope } = started;
  closeSync(launchFd);
  try {
    unlinkSync(launchPath);
  } catch {
    /* child still holds the fd */
  }
  child.unref();
  // This loop never yields to the event loop, so the helper is not reaped while it runs: its pid
  // stays this launch's, as a zombie at worst, and a membership read cannot match a reused pid.
  let occurrence: ScopeOccurrence | undefined;
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (scope && child.pid !== undefined && occurrence?.state !== "owned" && pidLive(child.pid)) occurrence = scopeOccurrence(scope, child.pid);
    try {
      const rec = readRecord(recPath);
      if (rec.custodianPid > 0 && rec.childPid > 0) {
        return rec;
      }
    } catch {
      /* record not written yet */
    }
    if (!pidLive(child.pid)) {
      const retained = scope ? abandonScope(scope, occurrence, opts, started) : "";
      let err = "";
      try {
        err = readFileSync(logPath, "utf8").trim();
      } catch {
        /* no log */
      }
      throw new Error(`custodian exited before ready: ${err || `pid ${String(child.pid)} gone`}${retained}`);
    }
    spawnSync("sleep", ["0.025"], { stdio: "ignore" });
  }
  // The launch is abandoned. With a scope, `systemd-run` may still be waiting on the user manager:
  // it is this process's own unreaped child, so its pid is safe to signal, and killing it first means
  // it can never exec a second custodian afterwards. A launch without a scope keeps today's behaviour.
  let retained = "";
  if (scope) {
    if (child.pid !== undefined && occurrence?.state !== "owned") occurrence = scopeOccurrence(scope, child.pid);
    child.kill("SIGKILL");
    retained = abandonScope(scope, occurrence, opts, started);
  }
  throw new Error(`custodian did not write a seat record at ${recPath}${retained}`);
}

/** The scope of an abandoned launch is never stopped by name. An occurrence this launch proved it
 *  created is waited on to unload by itself; any other unit, or one still loaded, is left running,
 *  and the returned text says why for the launch's error. A scope left that way gets a failed-launch
 *  marker beside the seat's record, so a drain lists it and a later reap clears it. */
function abandonScope(scope: string, occurrence: ScopeOccurrence | undefined, opts: LaunchSeatOpts, started: { recPath: string }): string {
  const left = (why: string, invocation?: string): string => {
    const id = basename(dirname(started.recPath));
    let noted: string;
    try {
      noteFailedLaunch(opts.root, id, scope, invocation);
      noted = `; a failed-launch marker beside the seat record at ${started.recPath} keeps it listed until a reap sees it gone`;
    } catch (e) {
      noted = `; its failed-launch marker could not be written: ${(e as Error).message}`;
    }
    return `; seat scope ${scope} was left running, because ${why}${noted}`;
  };
  if (occurrence === undefined) return left("this launch never saw its helper in that unit");
  switch (occurrence.state) {
    case "owned":
      try {
        awaitOwnedScopeEnd(scope, occurrence.invocation);
        return "";
      } catch (e) {
        return left((e as Error).message, occurrence.invocation);
      }
    case "foreign":
      return left("another unit already holds that name");
    case "unreadable":
      return left(`its ownership could not be read: ${occurrence.detail}`);
    case "not-yet":
      return left("this launch never saw its helper in that unit");
  }
}

/** Leaves the marker of a failed launch whose scope was left running. It is a file of its own and is
 *  only ever created, so it can never replace or truncate a custody record a late custodian wrote. */
export function noteFailedLaunch(root: string, id: string, scope: string, invocation: string | undefined): void {
  writeFailedLaunch(failedLaunchPath(root, id), { v: 1, id, scope, at: new Date().toISOString(), ...(invocation !== undefined ? { invocation } : {}) });
}

/** Every refusal a launch can make, then the custodian's spawn. A throw here means no process exists. */
function startCustodian(opts: LaunchSeatOpts, artifactRoot: string) {
  if (process.platform !== "linux") throw unsupportedTransport();
  const assignment = assignmentOf(opts);
  const service = launchingUserService();
  if (opts.userService !== undefined && service !== opts.userService)
    throw new Error(`this launch was placed in a scope of its own for the user service ${opts.userService}, and the launcher ${service === undefined ? "could not confirm it runs in a user service" : `runs in ${service}`}; the seat was not started`);
  if (service) assertUserManager(service);
  mkdirSync(opts.root, { recursive: true, mode: 0o700 });
  const id = assertSeatId(opts.id ?? seatId());
  const token = capabilityToken();
  const socket = assertSocketPathFits(socketPath(opts.root, id));
  const recPath = recordPath(opts.root, id);
  // A reserved id is spawned once. Reusing one would launch a second custodian over a live seat's
  // record, and the reference the manager already recorded would then address the wrong processes.
  if (existsSync(recPath)) throw new Error(`seat ${id} already holds a custody record at ${recPath}; a custody id is used for one launch`);
  mkdirSync(dirname(recPath), { recursive: true, mode: 0o700 });
  const logPath = join(dirname(recPath), "custodian.log");
  const run = runMarker();
  const scope = service ? seatScopeName(id) : undefined;
  const payload = JSON.stringify({
    id,
    name: opts.name,
    command: opts.spec.command,
    args: opts.spec.args,
    env: opts.spec.env ?? {},
    cwd: opts.cwd,
    socket,
    token,
    recordPath: recPath,
    logPath,
    confirm: opts.spec.confirm,
    confirmBefore: opts.spec.confirmBefore,
    confirmReady: opts.spec.confirmReady,
    confirmBlockers: opts.spec.confirmBlockers,
    confirmNotice: opts.spec.confirmNotice,
    ...(opts.spec.artifacts?.length ? { artifacts: opts.spec.artifacts, artifactRoot } : {}),
    run,
    ...assignment,
    ...(scope ? { scope } : {}),
    // Resolved HERE, not in the custodian: the custodian's environment is scrubbed to `PATH` plus the
    // run marker, so it cannot read an override the caller set.
    unattendedMs: unattendedMs(),
  });
  // Payload carries spec.env (provider keys) and the capability token.
  // argv is world-readable via /proc/<pid>/cmdline (0444). Inherit a 0600
  // file as stdin so the JSON never appears on argv. It is never written through a symlink.
  //
  // The run marker is the one thing deliberately ON argv, because that is the point of it: a census
  // must be able to attribute an orphan without the uid needed to read `/proc/<pid>/cwd`. It names a
  // run, never a credential.
  const launchPath = join(dirname(recPath), "launch.json");
  writePrivate(launchPath, payload);
  const launchFd = openSync(launchPath, "r");
  const argv = [process.execPath, custodianEntry(), RUN_MARKER_FLAG, run];
  // COTAL_RUN is re-exported so a custodian's own descendants stay attributable to the same run,
  // and so `/proc/<pid>/environ` answers the same question argv does for a reader who can read it.
  const env = { PATH: process.env.PATH ?? "", COTAL_RUN: run };
  if (scope) {
    // systemd-run's own refusal is said in the custodian log; it carries no payload value.
    const errFd = openSync(logPath, "a", 0o600);
    try {
      const child = spawnInScope(scope, id, argv, [launchFd, "ignore", errFd], env);
      return { child, launchFd, launchPath, recPath, logPath, scope };
    } finally {
      closeSync(errFd);
    }
  }
  const child = spawn(argv[0]!, argv.slice(1), { detached: true, stdio: [launchFd, "ignore", "ignore"], env, windowsHide: true });
  return { child, launchFd, launchPath, recPath, logPath, scope };
}

/** The record of a seat about to be adopted. Refuses a seat nobody can adopt: one whose custodian
 *  recorded its child's exit, or whose custodian process is gone (its pid is free or reused), because
 *  a client of such a seat reports it running for ever and never proves its exit. Such a seat is
 *  reaped, not adopted. */
export function loadSeat(root: string, id: string): SeatRecord {
  const path = recordPath(root, id);
  // A real record always decides. Only without one does a failed-launch marker explain the absence.
  if (!existsSync(path)) {
    const marker = readFailedLaunch(failedLaunchPath(root, id), id);
    if (marker) throw new Error(`seat ${id} has only a failed-launch marker: its launch failed before a seat record was written, so there is no seat to adopt; its scope ${marker.scope} is cleared once it is gone`);
  }
  const record = readRecord(path);
  if (existsSync(exitPath(path))) throw new Error(`seat ${id} has exited (its custodian recorded the exit); reap it instead of adopting it`);
  if (record.custodianStart !== undefined && processStartToken(record.custodianPid) !== record.custodianStart)
    throw new Error(`seat ${id} cannot be adopted: its custodian (pid ${record.custodianPid}) is gone; reap it instead`);
  return record;
}

export function readSeatFile(path: string): SeatRecord {
  return JSON.parse(readFileSync(path, "utf8")) as SeatRecord;
}
