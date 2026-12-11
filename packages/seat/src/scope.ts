import { spawn, spawnSync, type ChildProcess, type StdioOptions } from "node:child_process";
import { readFileSync } from "node:fs";

/** Where a launcher runs, as far as a stop of its unit is concerned. */
export type UserServiceTopology = { state: "inside"; unit: string } | { state: "outside" } | { state: "unknown"; reason: string };

/**
 * Whether a process whose `/proc/self/cgroup` holds `text` runs inside a systemd user SERVICE: its
 * cgroup sits under `user@<uid>.service`, at or below a `.service` group. Stopping that service ends
 * every process in its cgroup and every group below it, a custodian it spawned included, so a
 * custodian launched from there must start in a unit of its own.
 * - `inside`: such a service, named: the first `.service` group below `user@<uid>.service`, which
 *   may be the leaf or any ancestor of it.
 * - `outside`: proved not inside one: a login session, a scope, a system service, a CI runner. No
 *   user service stop owns a custodian launched there.
 * - `unknown`: the file could not be read, or is not the single unified (v2) line this reads. That is
 *   never taken as outside.
 */
export function classifyUserService(text: string | Error): UserServiceTopology {
  if (text instanceof Error) return { state: "unknown", reason: `the cgroup file could not be read (${(text as NodeJS.ErrnoException).code ?? "error"})` };
  const path = /^0::(\/[^\r\n]*)\n?$/.exec(text)?.[1];
  if (path === undefined) return { state: "unknown", reason: "the cgroup file is not a single unified (v2) hierarchy line" };
  const parts = path.split("/");
  const manager = parts.findIndex((p) => /^user@\d+\.service$/.test(p));
  const unit = manager < 0 ? undefined : parts.slice(manager + 1).find((p) => p.endsWith(".service"));
  return unit !== undefined ? { state: "inside", unit } : { state: "outside" };
}

/** {@link classifyUserService} for this process. */
export function userServiceTopology(): UserServiceTopology {
  let text: string | Error;
  try {
    text = readFileSync("/proc/self/cgroup", "utf8");
  } catch (e) {
    text = e as Error;
  }
  return classifyUserService(text);
}

/** The user service this process runs in, when it is known to run in one. */
export function launchingUserService(): string | undefined {
  const topology = userServiceTopology();
  return topology.state === "inside" ? topology.unit : undefined;
}

/** The transient scope a seat's custodian runs in: one per seat id, so its name addresses this seat only. */
export function seatScopeName(id: string): string {
  return `cotal-seat-${id}.scope`;
}

/** What `systemctl --user` and `systemd-run --user` need to reach the user manager, and nothing else. */
function busEnv(): Record<string, string> {
  const env: Record<string, string> = { PATH: process.env.PATH ?? "" };
  for (const key of ["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"] as const) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  return env;
}

/** Refuses before any process exists when the user manager does not answer, so a launch that needs a
 *  scope fails here instead of starting a custodian that its service's stop would kill. */
export function assertUserManager(service: string): void {
  const probe = spawnSync("systemctl", ["--user", "show", "--property=Version", "--value"], { encoding: "utf8", env: busEnv(), timeout: 5_000, windowsHide: true });
  if (probe.error || probe.status !== 0 || !probe.stdout.trim())
    throw new Error(`this launch runs inside the user service ${service}, so its seat needs a scope of its own, and the systemd user manager did not answer; the seat was not started`);
}

/**
 * Starts the custodian through `systemd-run --user --scope`, which places itself in the new scope and
 * then execs the custodian, so the returned child's pid is the custodian's. The scope is a sibling of
 * the launching service with no dependency on it, and it ends when its last process exits.
 *
 * Only paths and the run marker reach the command line; the launch payload still arrives on stdin.
 * `systemd-run` puts nothing of this process's environment on the scope's properties. The
 * Description is fixed to the seat id, because systemd would otherwise use the command line and put
 * those paths and the run marker on a unit property and in the user journal. Nothing reads the
 * Description back: a scope is identified by its unit name and invocation id only.
 */
export function spawnInScope(scope: string, id: string, argv: readonly string[], stdio: StdioOptions, env: Record<string, string>): ChildProcess {
  return spawn("systemd-run", ["--user", "--scope", "--quiet", "--collect", `--unit=${scope}`, `--description=cotal seat ${id}`, "--", ...argv], {
    detached: true,
    stdio,
    env: { ...busEnv(), ...env },
    windowsHide: true,
  });
}

/** What a read of `scope` says about whether this launch's own helper created it. */
export type ScopeOccurrence =
  | { state: "owned"; invocation: string }
  | { state: "not-yet" }
  | { state: "foreign" }
  | { state: "unreadable"; detail: string };

/**
 * Whether the unit named `scope` is the one this launch's `systemd-run` helper created, and if so
 * its invocation id. `helperPid` must be this process's own child and not yet reaped, so the pid
 * cannot belong to anything else. `systemd-run --scope` hands its own pid to the user manager when it
 * creates the scope, then execs the custodian in place, so that pid stays a member for the life of
 * the custodian. The outcomes:
 * - `owned`: the pid is listed in the scope's cgroup.procs. This unit occurrence is this launch's.
 * - `not-yet`: the unit is not loaded. Either the helper has not created it yet, or the user manager
 *   refused it. Nothing of ours exists under that name yet.
 * - `foreign`: the unit is loaded and the pid is not a member. Another occurrence holds the name.
 *   The helper has exited, or it never created a unit (the name was already taken).
 * - `unreadable`: the user manager or the cgroup file could not be read. Unknown, and reported as
 *   such: it never counts as proof either way.
 */
export function scopeOccurrence(scope: string, helperPid: number): ScopeOccurrence {
  const shown = spawnSync("systemctl", ["--user", "show", "--property=LoadState,ControlGroup,InvocationID", scope], { encoding: "utf8", env: busEnv(), timeout: 5_000, windowsHide: true });
  if (shown.error || shown.status !== 0) return classifyOccurrence(undefined, undefined, helperPid);
  const group = /^ControlGroup=(.+)$/m.exec(shown.stdout)?.[1];
  let procs: string | Error | undefined;
  if (group) {
    try {
      procs = readFileSync(`/sys/fs/cgroup${group}/cgroup.procs`, "utf8");
    } catch (e) {
      procs = e as Error;
    }
  }
  return classifyOccurrence(shown.stdout, procs, helperPid);
}

/** {@link scopeOccurrence} over what was read: the `systemctl show` output (undefined when the user
 *  manager did not answer) and the scope's cgroup.procs text (an Error when it could not be read). */
export function classifyOccurrence(shown: string | undefined, procs: string | Error | undefined, helperPid: number): ScopeOccurrence {
  if (shown === undefined) return { state: "unreadable", detail: "the systemd user manager did not answer" };
  if (/^LoadState=not-found$/m.test(shown)) return { state: "not-yet" };
  const invocation = /^InvocationID=([0-9a-f]{32})$/m.exec(shown)?.[1];
  if (!invocation || procs === undefined) return { state: "not-yet" };
  // The scope can empty and unload between the two reads; that is not a membership answer either.
  if (procs instanceof Error) return { state: "unreadable", detail: `its cgroup.procs could not be read (${(procs as NodeJS.ErrnoException).code ?? "error"})` };
  return procs.split("\n").includes(String(helperPid)) ? { state: "owned", invocation } : { state: "foreign" };
}

/**
 * Waits for the occurrence `invocation` of `scope`, which this launch proved it created, to unload by
 * itself once its processes are gone. It never stops the unit: a stop addresses the name, and the
 * name may already belong to a later occurrence by the time the stop lands. A unit still loaded at the
 * deadline is left running, and the throw says which case it is.
 */
export function awaitOwnedScopeEnd(scope: string, invocation: string, ms = 2_000): void {
  const deadline = Date.now() + ms;
  for (;;) {
    const shown = spawnSync("systemctl", ["--user", "show", "--property=LoadState,InvocationID", scope], { encoding: "utf8", env: busEnv(), timeout: 5_000, windowsHide: true });
    if (shown.error || shown.status !== 0) throw new Error(`seat scope ${scope} was retained: the systemd user manager did not answer`);
    if (/^LoadState=not-found$/m.test(shown.stdout)) return;
    if (/^InvocationID=([0-9a-f]{32})$/m.exec(shown.stdout)?.[1] !== invocation)
      throw new Error(`seat scope ${scope} was retained: it is no longer the occurrence this launch created`);
    if (Date.now() > deadline) throw new Error(`seat scope ${scope} was retained: processes are still in it, and it was left running`);
    // A synchronous pause with no child process: this runs inside the synchronous launch.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
}

/** The loaded unit's InvocationID under `scope`, or undefined when no unit is loaded. Throws when the
 *  user manager cannot say. */
export function loadedInvocation(scope: string): string | undefined {
  const shown = spawnSync("systemctl", ["--user", "show", "--property=LoadState,InvocationID", scope], { encoding: "utf8", env: busEnv(), timeout: 5_000, windowsHide: true });
  if (shown.error || shown.status !== 0) throw new Error(`the systemd user manager did not report seat scope ${scope}`);
  if (/^LoadState=not-found$/m.test(shown.stdout)) return undefined;
  return /^InvocationID=([0-9a-f]{32})$/m.exec(shown.stdout)?.[1] ?? "";
}

/** Whether the user manager still has `scope` loaded. Throws when it cannot say. */
export function scopeLoaded(scope: string): boolean {
  const shown = spawnSync("systemctl", ["--user", "show", "--property=LoadState", "--value", scope], { encoding: "utf8", env: busEnv(), timeout: 5_000, windowsHide: true });
  if (shown.error || shown.status !== 0) throw new Error(`the systemd user manager did not report seat scope ${scope}`);
  return shown.stdout.trim() !== "not-found";
}
