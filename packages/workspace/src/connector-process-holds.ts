import { readFileSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, sep } from "node:path";
import { globalConfigDir } from "@cotal-ai/core";

const unreadable = "local process liveness could not be verified";
const running = "a running process could still use this set";
const controlVerb = /^(?:supervise|__daemon-manager|__service-manager|daemon|__service-web|web)$/;
const disappeared = (error: unknown) => ["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "");

function isForeignEntry(argv: readonly string[], ownEntry: string, pid: string): boolean {
  // A mutable launch symlink does not say which installation a running process loaded.
  const verb = argv.findIndex(arg => controlVerb.test(arg));
  const candidate = argv.slice(0, verb).find(arg => isAbsolute(arg) && arg.endsWith("/dist/cotal.js"));
  if (!candidate || candidate === ownEntry || ownEntry.includes("*") || candidate.includes("/.cotal-generations/")) return false;
  try {
    if (readlinkSync(`/proc/${pid}/ns/mnt`) !== readlinkSync("/proc/self/ns/mnt") || realpathSync.native(candidate) !== candidate) return false;
    const root = dirname(dirname(candidate));
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    return pkg?.name === "cotal-ai" && pkg?.bin?.cotal === "./dist/cotal.js";
  } catch { return false; }
}

/** Process-table proof for old sets with no durable reservation, plus direct references to any set. */
export function connectorProcessHolds(id: { entry: string; path: string }, authenticated: boolean): {
  legacy?: string;
  forSet(path: string): string | undefined;
} {
  let legacy: string | undefined, unknown: string | undefined;
  const direct = new Set<string>();
  const sets = `${dirname(id.path)}${sep}`;
  const prefixes = new Set([sets, `${realpathSync.native(dirname(id.path))}${sep}`]);
  const config = realpathSync.native(globalConfigDir());
  const remember = (value: string) => {
    for (const prefix of prefixes) {
      for (const part of value.split(prefix).slice(1)) {
        const version = /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?(?=\/|:|$)/.exec(part)?.[0];
        if (version) direct.add(version);
      }
    }
  };
  try {
    if (process.platform !== "linux") throw new Error(unreadable);
    const uid = process.getuid?.();
    for (const pid of readdirSync("/proc")) {
      if (!/^\d+$/.test(pid) || Number(pid) === process.pid) continue;
      try {
        const status = readFileSync(`/proc/${pid}/status`, "utf8");
        const effective = /^Uid:\s+\d+\s+(\d+)/m.exec(status)?.[1];
        if (effective === undefined) throw new Error(unreadable);
        if (Number(effective) !== uid) continue;
        const argv = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
        if (!argv[0]) continue;
        for (const arg of argv) remember(arg);
        const control = argv.some(arg => controlVerb.test(arg)) && !isForeignEntry(argv, id.entry, pid);
        const custodian = argv.some(arg => arg.endsWith("/dist/custodian.js"));
        try {
          const env = readFileSync(`/proc/${pid}/environ`, "utf8").split("\0");
          for (const variable of env) remember(variable);
          const seat = custodian || env.some(value => /^COTAL_(?:MANAGER_INSTANCE|LIFECYCLE_UID|AGENT_FILE)=./.test(value));
          if ((control || seat) && usesConnectorHome(env, config, pid)) {
            if (control && !authenticated) unknown ??= "a running Manager or daemon has no proven connector version";
            // A directly launched or managed seat can outlive the process that loaded its connector.
            if (seat) legacy ??= running;
          }
        } catch (error) {
          if (disappeared(error)) continue;
          if (custodian || !loginProcess(argv[0])) legacy = unreadable;
          if (control) unknown = unreadable;
        }
      } catch (error) {
        if (!disappeared(error)) unknown = unreadable;
      }
    }
  } catch { unknown = unreadable; }
  return {
    legacy: unknown ?? legacy,
    forSet: path => direct.has(path.slice(sets.length)) ? running : authenticated ? undefined : unknown,
  };
}

function loginProcess(program: string): boolean {
  // Login plumbing does not host connectors. The command it launches is inspected separately.
  return /^(?:sshd(?:-session)?: |\(sd-pam\)$|\/(?:usr\/)?(?:sbin\/sshd(?:-session)?|lib\/systemd\/systemd)$)/.test(program);
}

function usesConnectorHome(env: readonly string[], current: string, pid: string): boolean {
  const xdg = env.find(value => value.startsWith("XDG_CONFIG_HOME="))?.slice("XDG_CONFIG_HOME=".length).trim();
  const home = env.find(value => value.startsWith("HOME="))?.slice("HOME=".length);
  const candidate = xdg || (home && join(home, ".config"));
  if (!candidate || !isAbsolute(candidate)) return true;
  try {
    if (readlinkSync(`/proc/${pid}/ns/mnt`) !== readlinkSync("/proc/self/ns/mnt") || readlinkSync(`/proc/${pid}/root`) !== readlinkSync("/proc/self/root")) return true;
    return realpathSync.native(join(candidate, "cotal")) === current;
  } catch { return true; }
}
