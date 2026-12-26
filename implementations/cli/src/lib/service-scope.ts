import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { resolveOnPath } from "@cotal-ai/workspace";

type Launch = { program: string; args: readonly string[]; cwd: string };

/** `launch` started in a systemd user scope of its own, when a systemd user manager answers.
 *  Linux apps such as T3 Code run each agent in a scope and stop that scope when its session
 *  ends, which ends every process in it, even one that started a session of its own. A service
 *  an agent started outside such a scope then outlives it.
 *
 *  With --scope, systemd-run execs the command once the scope holds it, so the process keeps its
 *  PID, start time, stdio and environment; systemd only adds INVOCATION_ID. If the scope cannot
 *  be made, systemd-run exits with its error and the launch fails; it is not retried unscoped.
 *  No stop removes the scope: a seat a stopped manager released for adoption keeps running in it,
 *  and systemd collects it once its last process exits.
 *
 *  Off Linux, or with no XDG_RUNTIME_DIR, no systemd-run or no user bus, there is no user manager,
 *  and so no scope of the caller to leave: `launch` is returned as it is. So it is for a caller in a
 *  login's own scope, as over SSH, when the user manager ends with the last login: the launch then
 *  stays in the login's scope, which outlives the login. `cgroup` is the caller's, as proc prints it. */
export function inOwnScope(launch: Launch, env: NodeJS.ProcessEnv, unit: { space: string; instanceId: string; launchRequestId: string }, cgroup?: string): Launch {
  const runner = userScopeRunner(env);
  if (!runner || loginOutlivesUserManager(env, cgroup ?? readFileSync("/proc/self/cgroup", "utf8"))) return launch;
  // A retry can carry the journaled instance and launch IDs of an attempt whose descendant still holds
  // that attempt's scope, so each launch adds a nonce of its own and no two launches share a unit.
  const name = `cotal-${createHash("sha256").update(unit.space).digest("hex").slice(0, 12)}-${unit.instanceId}-${unit.launchRequestId}-${randomBytes(4).toString("hex")}.scope`;
  return { ...launch, program: runner, args: ["--user", "--scope", "--quiet", "--collect", `--unit=${name}`, "--", launch.program, ...launch.args] };
}

/** The systemd-run to start a scope with, once the user manager answers on `env`'s runtime directory. */
function userScopeRunner(env: NodeJS.ProcessEnv): string | undefined {
  const runtime = env.XDG_RUNTIME_DIR;
  if (process.platform !== "linux" || !runtime) return undefined;
  if (!env.DBUS_SESSION_BUS_ADDRESS && !["bus", "systemd/private"].some((socket) => {
    try { return statSync(join(runtime, socket)).isSocket(); }
    catch { return false; }
  })) return undefined;
  const runner = resolveOnPath("systemd-run", env), systemctl = resolveOnPath("systemctl", env);
  if (!runner || !systemctl) return undefined;
  const answer = spawnSync(systemctl, ["--user", "show", "--property=Version", "--value"], { env, stdio: ["ignore", "pipe", "ignore"], encoding: "utf8", timeout: 5000 });
  return answer.status === 0 && answer.stdout.trim() ? runner : undefined;
}

/** Whether `cgroup` is a login session's scope, which systemd-logind keeps after the logout while a
 *  process runs in it, and the user manager stops after the last logout, with every scope in it.
 *  Lingering keeps the user manager running. */
function loginOutlivesUserManager(env: NodeJS.ProcessEnv, cgroup: string): boolean {
  if (!/\/user-\d+\.slice\/session-[^/\n]+\.scope(?:\/|$)/m.test(cgroup)) return false;
  const loginctl = resolveOnPath("loginctl", env);
  if (!loginctl) return true;
  const linger = spawnSync(loginctl, ["show-user", String(process.getuid!()), "--property=Linger", "--value"], { env, stdio: ["ignore", "pipe", "ignore"], encoding: "utf8", timeout: 5000 });
  return linger.status !== 0 || linger.stdout.trim() !== "yes";
}
