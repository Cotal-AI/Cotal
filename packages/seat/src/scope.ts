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
