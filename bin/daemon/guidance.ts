import { existsSync } from "node:fs";
import { codeSpan, CommandFailure, homeCotalDir, resolveOnPath, shellPath, windowsShellWord, type Presentation } from "@cotal-ai/workspace";
import { EndpointRefusal, type DaemonPaths } from "./endpoint.js";
import { processBirth, readLifetimeRecord } from "./lifetime.js";

/** An unavailable systemd installation is different from an unreachable systemd user manager. */
export function daemonServiceRequirement(home?: string): CommandFailure | undefined {
  if (process.platform !== "linux" || (existsSync("/run/systemd/system") && resolveOnPath("systemctl"))) return undefined;
  return new CommandFailure("refused", "UNSUPPORTED", "The Linux background service requires systemd. This environment does not provide both a running systemd and systemctl on PATH.", {
    remedy: `Manage an existing systemd service from an environment with systemd and systemctl on PATH as the same user. If no daemon is installed or running, run ${codeSpan(daemonCommandCopy("serve", home))} under your own supervisor. Use \`cotal update --self\` for manual updates.`,
  });
}

export function missingSpaceRemedy(home?: string, output: Presentation = "rich"): string {
  const command = daemonCommandCopy("spaces", home, output === "rich" ? [] : [`--${output}`]);
  return `Check the space name or run ${codeSpan(command)} to list the spaces this daemon sees.`;
}

export const NON_USER_AUTH_MESSAGE = "this space does not use user sign-in. The machine service hosts Managers only for user-auth participant spaces";
export const NON_USER_AUTH_REMEDY = "run `cotal up` in the folder that hosts the local space. Its stack runs the Manager";

export function foreignDaemonUpdateReport(entry: string): string {
  return `machine daemon: the background service belongs to another Cotal installation (${entry}). This update did not start or stop it.`;
}

export const windowsDaemonHomeAccess = "its owner must be you, SYSTEM or Administrators, and its Windows ACL may grant access only to those accounts";

/** Name PowerShell when its quoting is needed to copy the daemon home unchanged. */
export function windowsDaemonRemedy(op: "install" | "serve" | "start", home?: string): string {
  const shell = home !== undefined && home !== homeCotalDir() && windowsShellWord(home) === undefined ? " in PowerShell" : "";
  return `${codeSpan(daemonCommandCopy(op, home))}${shell}`;
}

export function windowsDaemonFirstStart(home?: string): string {
  return `install a scheduled task with ${windowsDaemonRemedy("install", home)}, or run the daemon in the foreground with ${windowsDaemonRemedy("serve", home)}`;
}

/** A copyable command for this daemon. Tuples keep option values distinct from boolean flags;
 *  leading-hyphen values need `=` even when shell-quoted. */
export function daemonCommandCopy(op: string, home?: string, args: readonly (string | readonly [string, string])[] = []): string {
  const quote = process.platform === "win32"
    ? (value: string) => windowsShellWord(value) ?? `'${value.replaceAll("'", "''")}'`
    : shellPath;
  const words: (string | readonly [string, string])[] = ["cotal", "daemon", op, ...args];
  if (home !== undefined && home !== homeCotalDir()) words.push(["--daemon-home", home]);
  return words.map(word => typeof word === "string" ? quote(word)
    : `${word[0]}${word[1].startsWith("-") ? "=" : " "}${quote(word[1])}`).join(" ");
}

export function otherRuntimeRefusal(error: unknown, paths: DaemonPaths, home?: string): unknown {
  if (process.platform !== "linux" || !(error instanceof EndpointRefusal) || (error.code !== "NOT_RUNNING" && error.code !== "LOCK_HELD")) return error;
  const holder = readLifetimeRecord(paths.lock);
  if (!holder?.socket || holder.socket.path === paths.socket || !holder.start || processBirth(holder.pid) !== holder.start) return error;
  return new EndpointRefusal(error.code, `${error.message}. The live daemon recorded a socket in a different runtime directory.`,
    `use the same XDG_RUNTIME_DIR as the running daemon, then run ${codeSpan(daemonCommandCopy("status", home))}`);
}
