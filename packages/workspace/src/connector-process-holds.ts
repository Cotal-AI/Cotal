import { readFileSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, sep } from "node:path";
import { globalConfigDir } from "@cotal-ai/core";

const unreadable = "local process liveness could not be verified";
const running = "a running process could still use this set";
const controlVerb = /^(?:supervise|__daemon-manager|__service-manager|__machine-manager|daemon|__service-web|web)$/;
const disappeared = (error: unknown) => ["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "");
const executionParent = (entry: string) => dirname(dirname(dirname(dirname(entry))));

function isForeignEntry(argv: readonly string[], ownEntry: string, pid: string): boolean {
  // A mutable launch symlink does not say which installation a running process loaded.
  const verb = argv.findIndex(arg => controlVerb.test(arg));
  const candidate = argv.slice(0, verb).find(arg => isAbsolute(arg) && arg.endsWith("/dist/cotal.js"));
  if (!candidate || candidate === ownEntry || ownEntry.includes("*")) return false;
  try {
    if (readlinkSync(`/proc/${pid}/ns/mnt`) !== readlinkSync("/proc/self/ns/mnt") || realpathSync.native(candidate) !== candidate) return false;
    const retained = /^(.*)\/\.cotal-generations\/[0-9a-f]{32}\/cotal-ai\/dist\/cotal\.js$/.exec(candidate);
    if (retained) return retained[1] !== executionParent(ownEntry);
    const root = dirname(dirname(candidate));
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    return pkg?.name === "cotal-ai" && pkg?.bin?.cotal === "./dist/cotal.js";
  } catch { return false; }
}

function rememberProcessFiles(proc: string, remember: (path: string) => void, checkTime: () => void): void {
  remember(readlinkSync(`${proc}/cwd`).replace(/ \(deleted\)$/, ""));
  for (const line of readFileSync(`${proc}/maps`, "utf8").split("\n")) {
    checkTime();
    const path = /^\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+(\/.*)$/.exec(line)?.[1];
    if (path) remember(path.replace(/\\012/g, "\n").replace(/ \(deleted\)$/, ""));
  }
  for (const fd of readdirSync(`${proc}/fd`)) {
    checkTime();
    try { remember(readlinkSync(`${proc}/fd/${fd}`).replace(/ \(deleted\)$/, "")); }
    catch (error) { if (!disappeared(error)) throw error; }
  }
}

const limitText = (ms: number) => ms >= 1000 ? `${ms / 1000} s` : `${ms} ms`;

/** Process-table proof for old sets with no durable reservation, plus direct references to any set. The caller
 *  sets the time limit: a scan that does not finish within it decides nothing, so every set stays. */
export function connectorProcessHolds(id: { entry: string; path: string }, authenticated: boolean, scanMs: number): {
  legacy?: string;
  forSet(path: string): string | undefined;
} {
  let legacy: string | undefined, unknown: string | undefined, controlHold: string | undefined;
  const direct = new Set<string>();
  const sets = `${dirname(id.path)}${sep}`;
  const prefixes = new Set([sets]);
  const ownStore = join(executionParent(id.entry), ".cotal-generations") + sep;
  const remember = (value: string) => {
    for (const prefix of prefixes) {
      for (const part of value.split(prefix).slice(1)) {
        const version = /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.+-]+)?(?=[/:" ,;]|$)/.exec(part)?.[0];
        if (version) direct.add(version);
      }
    }
  };
  const deadline = performance.now() + scanMs;
  let processes = 0;
  const expired = new Error("process check time limit");
  const checkTime = () => { if (performance.now() >= deadline) throw expired; };
  try {
    if (process.platform !== "linux") return { forSet: () => "local process checks are unavailable on this platform" };
    prefixes.add(`${realpathSync.native(dirname(id.path))}${sep}`);
    const config = realpathSync.native(globalConfigDir());
    const uid = process.geteuid?.(), mount = readlinkSync("/proc/self/ns/mnt"), root = readlinkSync("/proc/self/root");
    if (uid === undefined) throw new Error(unreadable);
    const pids = readdirSync("/proc").filter(pid => /^\d+$/.test(pid));
    processes = pids.length;
    for (const pid of pids) {
      checkTime();
      if (Number(pid) === process.pid) continue;
      try {
        const proc = `/proc/${pid}`;
        const status = readFileSync(`${proc}/status`, "utf8");
        const effective = /^Uid:\s+\d+\s+(\d+)/m.exec(status)?.[1];
        if (effective === undefined) throw new Error(unreadable);
        if (/^Kthread:\s+1$/m.test(status) || (/^State:\s+[ZX]\b/m.test(status) && /^Threads:\s+1$/m.test(status))) continue;
        const argv = readFileSync(`${proc}/cmdline`, "utf8").split("\0");
        for (const arg of argv) remember(arg);
        if (Number(effective) !== uid) {
          if (argv.some(arg => arg === id.entry || arg.startsWith(ownStore) && arg.endsWith("/dist/cotal.js")) ||
              argv.some(arg => /(?:^|\/)(?:cotal|cotal\.js)$/.test(arg))) unknown ??= "a Cotal process is running under another account";
          continue;
        }
        const control = argv.some(arg => controlVerb.test(arg)) && !isForeignEntry(argv, id.entry, pid);
        const custodian = argv.some(arg => arg.endsWith("/dist/custodian.js"));
        try {
          if (readlinkSync(`${proc}/ns/mnt`) !== mount || readlinkSync(`${proc}/root`) !== root) unknown = unreadable;
          rememberProcessFiles(proc, remember, checkTime);
          checkTime();
          const env = readFileSync(`${proc}/environ`, "utf8").split("\0");
          for (const variable of env) remember(variable);
          const seat = custodian || env.some(value => /^COTAL_(?:MANAGER_INSTANCE|LIFECYCLE_UID|AGENT_FILE)=./.test(value));
          if ((control || seat) && usesConnectorHome(env, config, pid)) {
            if (control && !authenticated) controlHold ??= "a running Manager or daemon has no proven connector version";
            // A directly launched or managed seat can outlive the process that loaded its connector.
            if (seat) legacy ??= running;
          }
        } catch (error) {
          if (error === expired) throw error;
          if (disappeared(error)) {
            // A live process can lack a readable cwd or fd directory. Confirm it exited.
            const after = readFileSync(`${proc}/status`, "utf8");
            if (/^State:\s+[ZX]\b/m.test(after) && /^Threads:\s+1$/m.test(after)) continue;
          }
          if (control || custodian || !loginProcess(argv[0] ?? "")) unknown = unreadable;
        }
      } catch (error) {
        if (error === expired) throw error;
        if (!disappeared(error)) unknown = unreadable;
      }
    }
    checkTime();
  } catch (error) {
    unknown = error === expired ? `the process check did not finish within ${limitText(scanMs)} (${processes} processes)` : unreadable;
  }
  return {
    legacy,
    forSet: path => direct.has(path.slice(sets.length)) ? running : unknown ?? controlHold,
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
