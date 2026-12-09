import { lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { globalConfigDir } from "@cotal-ai/core";
import { assertRecordIdentity, CONNECTOR_WRITE_ENV, executionIdentity, findCotalRoot, homeCotalDir, type ProcessIdentityRecord } from "@cotal-ai/workspace";

const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

export function readSupervisorEnvironment(pid: number): NodeJS.ProcessEnv {
  return Object.fromEntries(readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").flatMap(value => {
    const split = value.indexOf("=");
    return split < 0 ? [] : [[value.slice(0, split), value.slice(split + 1)]];
  }));
}

export function canonicalStatePath(path: string): string {
  if (!isAbsolute(path)) throw new Error("relative state path");
  try { return realpathSync.native(path); }
  catch (error) {
    // A missing directory can acquire state later. A dangling symlink cannot prove separation.
    if (!missing(error) || lstatSync(path, { throwIfNoEntry: false })) throw error;
    return join(canonicalStatePath(dirname(path)), basename(path));
  }
}

export function withinStatePath(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export function hasStateReferences(proc: string, overlaps: (path: string) => boolean): boolean {
  const sockets = new Set<string>();
  for (const fd of readdirSync(`${proc}/fd`)) {
    let path: string;
    try { path = readlinkSync(`${proc}/fd/${fd}`); }
    catch (error) { if (missing(error)) continue; throw error; }
    if (isAbsolute(path) && overlaps(path)) return true;
    const inode = /^socket:\[(\d+)\]$/.exec(path)?.[1];
    if (inode) sockets.add(inode);
  }
  for (const line of readFileSync(`${proc}/maps`, "utf8").split("\n")) {
    const path = /^\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+(\/.*)$/.exec(line)?.[1];
    if (path && (path.includes("\\012") || overlaps(path))) return true;
  }
  return sockets.size > 0 && readFileSync(`${proc}/net/unix`, "utf8").split("\n").some(line => {
    const match = /^(?:\S+\s+){6}(\d+)\s+(\/.*)$/.exec(line);
    return match !== null && sockets.has(match[1]!) && overlaps(match[2]!);
  });
}

/** Without a launch entry, exclude a standalone supervisor only when its state is separate. */
export function supervisorStateIsSeparate(pin: ProcessIdentityRecord | { pid: number }, uid: number, argv: readonly string[],
  cwd: string | undefined, env: NodeJS.ProcessEnv, entry: string, registeredRoots: readonly string[]): boolean {
  if (!("token" in pin) || !cwd || uid !== process.getuid?.() || !env.HOME || env.NODE_OPTIONS || env.NODE_PATH) return false;
  const verb = argv.find(arg => ["supervise", "__daemon-manager", "__service-manager", "__machine-manager"].includes(arg));
  if (verb !== "supervise" && verb !== "__daemon-manager") return false;
  // An implicit selection can pick a registered root instead of the launch directory.
  if (!env.COTAL_SPACE && !argv.slice(argv.indexOf(verb) + 1).some(arg => arg === "--space" || arg.startsWith("--space="))) return false;
  const proc = `/proc/${pin.pid}`, runtime = `/run/user/${uid}`;
  try {
    if (readlinkSync(`${proc}/ns/mnt`) !== readlinkSync("/proc/self/ns/mnt")) return false;
    const root = statSync(`${proc}/root`), ownRoot = statSync("/");
    if (root.dev !== ownRoot.dev || root.ino !== ownRoot.ino || realpathSync.native(cwd) !== cwd) return false;
    const execution = executionIdentity();
    const install = dirname(dirname(execution?.logicalEntry ?? entry));
    const projects = [findCotalRoot(), ...registeredRoots].map(canonicalStatePath);
    const project = canonicalStatePath(findCotalRoot(cwd));
    if (projects.some(own => withinStatePath(own, project) || withinStatePath(project, own))) return false;
    const own = [homeCotalDir(), globalConfigDir(), join(process.env.XDG_RUNTIME_DIR || runtime, "cotal"),
      process.env.COTAL_SEAT_ROOT ?? join(homedir(), ".cotal", "seats"), install, dirname(dirname(entry)),
      join(dirname(dirname(install)), ".cotal-generations"),
      ...projects.map(root => join(root, ".cotal"))].map(canonicalStatePath);
    const overlaps = (path: string) => {
      const clean = path.replace(/ \(deleted\)$/, "");
      const resolved = canonicalStatePath(clean);
      return own.some(root => withinStatePath(root, clean) || withinStatePath(root, resolved) || withinStatePath(resolved, root));
    };
    const peer = [env.COTAL_HOME || join(env.HOME, ".cotal"),
      join(env.XDG_CONFIG_HOME?.trim() || join(env.HOME, ".config"), "cotal"),
      join(env.XDG_RUNTIME_DIR || runtime, "cotal"), env.COTAL_SEAT_ROOT ?? join(env.HOME, ".cotal", "seats"),
      join(project, ".cotal")];
    const write = env[CONNECTOR_WRITE_ENV];
    if (write) peer.push(write);
    const launch = argv[argv.indexOf(verb) - 1];
    return !!launch && !overlaps(resolve(cwd, launch)) && !peer.some(overlaps) && !hasStateReferences(proc, overlaps) &&
      readlinkSync(`${proc}/cwd`) === cwd && assertRecordIdentity(pin).kind === "match";
  } catch { return false; }
}
