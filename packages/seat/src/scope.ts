import { spawn, spawnSync, type ChildProcess, type StdioOptions } from "node:child_process";
import { readFileSync } from "node:fs";

/**
 * The systemd user unit a launcher runs in, when it runs inside a user SERVICE: its cgroup sits under
 * `user@<uid>.service` and its leaf is a `.service`. Stopping that service ends every process in its
 * cgroup, a custodian it spawned included, so a custodian launched from there must start in a unit
 * of its own. Undefined for a terminal session, a system service or a CI runner: no user service
 * stop owns a custodian launched there, and it starts as a plain detached process.
 */
export function launchingUserService(): string | undefined {
  let line: string | undefined;
  try {
    line = readFileSync("/proc/self/cgroup", "utf8").split("\n").find((l) => l.startsWith("0::"));
  } catch {
    return undefined;
  }
  const path = line?.slice(3) ?? "";
  if (!/\/user@\d+\.service\//.test(path)) return undefined;
  const leaf = path.split("/").at(-1) ?? "";
  return leaf.endsWith(".service") ? leaf : undefined;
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
  const probe = spawnSync("systemctl", ["--user", "show", "--property=Version", "--value"], { encoding: "utf8", env: busEnv(), timeout: 5_000 });
  if (probe.error || probe.status !== 0 || !probe.stdout.trim())
    throw new Error(`this launch runs inside the user service ${service}, so its seat needs a scope of its own, and the systemd user manager did not answer; the seat was not started`);
}

/**
 * Starts the custodian through `systemd-run --user --scope`, which places itself in the new scope and
 * then execs the custodian, so the returned child's pid is the custodian's. The scope is a sibling of
 * the launching service with no dependency on it, and it ends when its last process exits.
 *
 * Only paths and the run marker reach the command line; the launch payload still arrives on stdin.
 * `systemd-run` puts nothing of this process's environment on the scope's properties.
 */
export function spawnInScope(scope: string, argv: readonly string[], stdio: StdioOptions, env: Record<string, string>): ChildProcess {
  return spawn("systemd-run", ["--user", "--scope", "--quiet", "--collect", `--unit=${scope}`, "--", ...argv], {
    detached: true,
    stdio,
    env: { ...busEnv(), ...env },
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
  const shown = spawnSync("systemctl", ["--user", "show", "--property=LoadState,ControlGroup,InvocationID", scope], { encoding: "utf8", env: busEnv(), timeout: 5_000 });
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

/** Stops `scope` only while it is still the occurrence `invocation` names, which this launch proved
 *  it created. Any other occurrence under that name is left alone, and the throw says so. */
export function stopOwnedScope(scope: string, invocation: string): void {
  const shown = spawnSync("systemctl", ["--user", "show", "--property=LoadState,InvocationID", scope], { encoding: "utf8", env: busEnv(), timeout: 5_000 });
  if (shown.error || shown.status !== 0) throw new Error(`seat scope ${scope} was retained: the systemd user manager did not answer`);
  if (/^LoadState=not-found$/m.test(shown.stdout)) return;
  if (/^InvocationID=([0-9a-f]{32})$/m.exec(shown.stdout)?.[1] !== invocation)
    throw new Error(`seat scope ${scope} was retained: it is no longer the occurrence this launch created`);
  stopScope(scope);
}

/** Whether the user manager still has `scope` loaded. Throws when it cannot say. */
export function scopeLoaded(scope: string): boolean {
  const shown = spawnSync("systemctl", ["--user", "show", "--property=LoadState", "--value", scope], { encoding: "utf8", env: busEnv(), timeout: 5_000 });
  if (shown.error || shown.status !== 0) throw new Error(`the systemd user manager did not report seat scope ${scope}`);
  return shown.stdout.trim() !== "not-found";
}

/** Stops this seat's own scope, which ends every process still in it, and proves it unloaded. */
export function stopScope(scope: string): void {
  if (!scopeLoaded(scope)) return;
  const stopped = spawnSync("systemctl", ["--user", "stop", scope], { encoding: "utf8", env: busEnv(), timeout: 30_000 });
  if (stopped.error || stopped.status !== 0) throw new Error(`seat scope ${scope} did not stop`);
  const deadline = Date.now() + 5_000;
  while (scopeLoaded(scope)) {
    if (Date.now() > deadline) throw new Error(`seat scope ${scope} stopped but is still loaded`);
    spawnSync("sleep", ["0.05"], { stdio: "ignore" });
  }
}
