import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { brokerAddressKey, findCotalRoot, loadPreparedSpaces, readMeshRegistry, type MeshEntry, type ProcessIdentityRecord } from "@cotal-ai/workspace";
import { serviceDefinitionStore } from "./service-definitions.js";
import { localServiceRecordSpaces, serviceInstances } from "./service-instances.js";
import { localCustody, stateOverlap, updateWriteRoots } from "./update-manager-service-linux.js";
import { startedAgo } from "./update-manager-age-linux.js";
import { readStateReferences, readSupervisorEnvironment, type StateReferences } from "./update-manager-state-linux.js";

const code = (error: unknown) => (error as NodeJS.ErrnoException).code;
const refuse = (reason: string): never => { throw new Error(reason); };
const DELETED = " (deleted)";

/** What stops the update telling which code a host loaded. A loader flag or NODE_PATH never proves
 *  isolation, so each only names the refusal when nothing else would have refused. */
export type GoneCause = "source" | "loader" | "path" | "sourcePath" | "loaderPath";
export type GoneVerdict = { kind: "admit" } | { kind: "refuse" } | { kind: "unbounded"; cause: GoneCause };

interface DaemonLaunch { entry: string; space: string; home: string; source: boolean; loader?: string }

const LOADER_FLAGS = new Set(["--import", "--require", "-r", "--loader", "--experimental-loader"]);

/** Between the program and the entry: the heap flag, and at most one loader-family flag with no value
 *  attached followed by its value as a file URL. The URL's path is returned; anything else is not a shape
 *  this rule reads. */
function preloadOf(args: readonly string[]): { loader?: string } | undefined {
  let loader: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!, value = args[i + 1];
    if (arg === "--max-semi-space-size=1") continue;
    if (!LOADER_FLAGS.has(arg) || loader !== undefined || !value?.startsWith("file://")) return;
    try { loader = fileURLToPath(value); } catch { return; }
    if (!isAbsolute(loader)) return;
    i++;
  }
  return { ...(loader === undefined ? {} : { loader }) };
}

/** NODE_PATH as absolute folders. A relative or empty entry resolves against a working folder that is
 *  gone, so it is not a shape this rule reads. */
function nodePathOf(env: NodeJS.ProcessEnv): string[] | undefined {
  if (!env.NODE_PATH) return [];
  const entries = env.NODE_PATH.split(":");
  return entries.every(entry => entry && isAbsolute(entry) && resolve(entry) === entry) ? entries : undefined;
}

function daemonLaunch(argv: readonly string[], env: NodeJS.ProcessEnv): DaemonLaunch | undefined {
  const verb = argv.indexOf("__daemon-manager");
  if (verb < 2 || argv.lastIndexOf("__daemon-manager") !== verb) return;
  const entry = argv[verb - 1], preload = preloadOf(argv.slice(1, verb - 1));
  if (!entry || !isAbsolute(entry) || !/\/dist\/cotal\.js$|\/bin\/cotal\.ts$/.test(entry) || !preload) return;
  const options = new Map<string, string>();
  for (let i = verb + 1; i < argv.length; i += 2) {
    const key = argv[i]!, value = argv[i + 1];
    if (!key.startsWith("--") || !value || value.startsWith("--") || options.has(key)) return;
    options.set(key, value);
  }
  const space = options.get("--space"), home = env.COTAL_HOME || join(env.HOME!, ".cotal");
  if (!space || !isAbsolute(home) || resolve(home) !== home) return;
  return { entry, space, home, source: entry.endsWith("/bin/cotal.ts"), ...preload };
}

/** True only when a lookup of every component, without following a final link, finds nothing, and each
 *  parent it passed through was readable. A link that exists, even a dangling one, is not missing. */
function verifiedMissing(path: string): boolean {
  if (!isAbsolute(path) || resolve(path) !== path || path === "/") return false;
  const parts = path.split("/").filter(Boolean);
  let current = "/";
  for (const [index, part] of parts.entries()) {
    const next = join(current, part);
    let stat;
    try { stat = lstatSync(next); }
    catch (error) { return code(error) === "ENOENT"; }
    if (index === parts.length - 1) return false;
    if (stat.isSymbolicLink()) {
      try { current = realpathSync.native(next); } catch { return false; }
    } else if (stat.isDirectory()) current = next;
    else return false;
  }
  return false;
}

function statFields(pid: number): string[] {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  return stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/);
}

function identityOf(pin: ProcessIdentityRecord, uid: number): string {
  const fields = statFields(pin.pid), token = fields[19];
  if (token !== pin.token || /^[ZXx]$/.test(fields[0] ?? "")) refuse("the process lifetime changed");
  const owners = /^Uid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)/m.exec(readFileSync(`/proc/${pin.pid}/status`, "utf8"));
  if (!owners || owners.slice(1, 5).some(value => value !== String(uid))) refuse("the process belongs to another user");
  return `${pin.pid}:${token}:${uid}`;
}

function viewsOf(pid: number): string[] {
  const proc = `/proc/${pid}`, views: string[] = [];
  for (const name of ["mnt", "net", "pid", "user", "ipc", "uts", "cgroup"]) {
    try { views.push(`${name}=${readlinkSync(`${proc}/ns/${name}`)}`); }
    catch (error) { if (name === "mnt" || code(error) !== "ENOENT") throw error; }
  }
  if (views[0] !== `mnt=${readlinkSync("/proc/self/ns/mnt")}`) refuse("the process mount namespace differs");
  const root = statSync(`${proc}/root`, { bigint: true }), ours = statSync("/", { bigint: true });
  if (root.dev !== ours.dev || root.ino !== ours.ino) refuse("the process filesystem root differs");
  return views;
}

function assertSameCommand(pid: number, argv: readonly string[], cwd: string, env: NodeJS.ProcessEnv): string {
  const proc = `/proc/${pid}`;
  if (readFileSync(`${proc}/cmdline`, "utf8").split("\0").filter(Boolean).join("\0") !== argv.join("\0") ||
    readlinkSync(`${proc}/cwd`) !== cwd || JSON.stringify(readSupervisorEnvironment(pid)) !== JSON.stringify(env)) refuse("the launch coordinates changed");
  return readlinkSync(`${proc}/exe`);
}

function namesCwd(pid: number, cwd: string): boolean {
  try {
    const named = lstatSync(cwd, { bigint: true }), held = statSync(`/proc/${pid}/cwd`, { bigint: true });
    return named.dev === held.dev && named.ino === held.ino;
  } catch (error) { if (code(error) === "ENOENT") return false; throw error; }
}

function assertGone(pid: number, launch: DaemonLaunch, cwd: string): void {
  const folder = cwd.endsWith(DELETED) ? cwd.slice(0, -DELETED.length) : undefined;
  if (!folder || !verifiedMissing(folder) || namesCwd(pid, cwd)) refuse("the working folder is not observed deleted");
  if (!verifiedMissing(launch.entry)) refuse("the launch entry is not observed deleted");
  if (!verifiedMissing(launch.home)) refuse("the claimed home is not verified missing");
}

function childrenOf(pid: number): string[] {
  const found = new Set<string>();
  for (const task of readdirSync(`/proc/${pid}/task`)) {
    try { for (const child of readFileSync(`/proc/${pid}/task/${task}/children`, "utf8").split(/\s+/).filter(Boolean)) found.add(child); }
    catch (error) { if (code(error) !== "ENOENT") throw error; }
  }
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try { if (statFields(Number(name))[1] === String(pid)) found.add(name); }
    catch (error) { if (code(error) !== "ENOENT" && code(error) !== "ESRCH") throw error; }
  }
  return [...found].sort();
}

function cgroupOf(pid: number): string {
  const lines = readFileSync(`/proc/${pid}/cgroup`, "utf8").split("\n").filter(Boolean);
  const unit = (part: string) => part.endsWith(".service") && !/^user@\d+\.service$/.test(part);
  if (!lines.length || lines.some(line => line.split(":").slice(2).join(":").split("/").some(unit))) refuse("the process runs in a service unit");
  return lines.join("\n");
}

function recordedPorts(entries: readonly MeshEntry[]): number[] {
  const ports = new Set<number>();
  const server = (value: unknown) => {
    const key = typeof value === "string" ? brokerAddressKey(value) : undefined;
    if (!key) refuse("a recorded broker address cannot be read");
    ports.add(Number(key!.slice(key!.lastIndexOf(":") + 1)));
  };
  for (const entry of entries) server(entry.server);
  for (const space of localServiceRecordSpaces()) {
    for (const { record: { value } } of serviceDefinitionStore(space).list()) {
      if (value.launch.type !== "adapter") continue;
      const options = value.launch.options;
      if (options.server !== undefined) server(options.server);
      for (const name of ["console-port", "ws-port"]) if (typeof options[name] === "number") ports.add(options[name]);
    }
    for (const { record: { value } } of serviceInstances(space)) for (const url of value.adapterReadiness?.listener?.nats ?? []) server(url);
  }
  ports.delete(0);
  return [...ports].sort((a, b) => a - b);
}

const tcpPort = (address: string | undefined) => {
  const port = /^[0-9A-F]+:([0-9A-F]{4})$/i.exec(address ?? "")?.[1];
  return port === undefined ? refuse("a TCP socket address cannot be read") : parseInt(port, 16);
};

/** The kind of every socket in the process's network namespace: TCP rows carry local and peer ports,
 *  the other kinds carry none. A table the kernel does not have is skipped; an unreadable one throws. */
function socketKinds(proc: string): Map<string, number[]> {
  const kinds = new Map<string, number[]>();
  for (const table of ["tcp", "tcp6", "udp", "udp6", "raw", "raw6", "netlink", "packet"]) {
    let text: string;
    try { text = readFileSync(`${proc}/net/${table}`, "utf8"); }
    catch (error) { if (code(error) === "ENOENT") continue; throw error; }
    for (const line of text.split("\n").slice(1)) {
      const field = line.trim().split(/\s+/), inode = field[table === "packet" ? 8 : 9];
      if (inode && /^\d+$/.test(inode)) kinds.set(inode, table.startsWith("tcp") ? [tcpPort(field[1]), tcpPort(field[2])] : []);
    }
  }
  return kinds;
}

/** The TCP sockets the process holds as `inode local>peer`. A socket of no readable kind refuses; a
 *  unix socket is judged by its path alone. */
function tcpSockets(proc: string, held: StateReferences): { text: string[]; ports: number[] } {
  const kinds = socketKinds(proc), unix = new Set(held.unix.map(row => row.inode)), text: string[] = [], ports: number[] = [];
  for (const inode of held.inodes) {
    const row = kinds.get(inode);
    if (row === undefined && !unix.has(inode)) refuse("a socket has no readable kind");
    if (row?.length) { text.push(`${inode} ${row[0]}>${row[1]}`); ports.push(...row); }
  }
  return { text, ports };
}

function assertSeparate(launch: DaemonLaunch, nodePath: readonly string[], exe: string, held: StateReferences, overlaps: (path: string) => boolean): void {
  if (held.unix.some(row => row.state !== "00000001" && row.state !== "01")) refuse("a unix socket is connected and its peer cannot be read");
  const paths = [launch.entry, launch.home, exe, ...(launch.loader ? [launch.loader] : []), ...nodePath,
    ...held.files, ...held.maps, ...held.unix.map(row => row.path).filter(Boolean)];
  if (held.maps.some(path => path.includes("\\012")) || paths.some(overlaps)) refuse("the process overlaps what the update writes");
}

function inspectDaemon(pin: ProcessIdentityRecord, uid: number, argv: readonly string[], cwd: string, env: NodeJS.ProcessEnv,
  launch: DaemonLaunch, nodePath: readonly string[], entry: string) {
  const proc = `/proc/${pin.pid}`;
  const identity = identityOf(pin, uid), views = viewsOf(pin.pid), exe = assertSameCommand(pin.pid, argv, cwd, env);
  assertGone(pin.pid, launch, cwd);
  const children = childrenOf(pin.pid), cgroup = cgroupOf(pin.pid);
  if (children.length) refuse("the process has a child");
  const registry = readMeshRegistry();
  if (registry.unusable.length) throw registry.unusable[0];
  const projects = [findCotalRoot(), ...registry.entries.map(row => row.root), ...loadPreparedSpaces().map(row => row.root)];
  if (localCustody(pin, registry.entries, projects, launch.space)) refuse("the update records this Manager");
  const roots = updateWriteRoots(entry, projects, "cotal"), ports = recordedPorts(registry.entries);
  const held = readStateReferences(proc), tcp = tcpSockets(proc, held);
  assertSeparate(launch, nodePath, exe, held, stateOverlap(roots));
  if (tcp.ports.some(port => ports.includes(port))) refuse("a TCP socket uses a port the updated home records");
  return { identity, views, exe, cwd, children, cgroup, roots, ports, held, tcp: tcp.text };
}

function causeOf(launch: DaemonLaunch, nodePath: readonly string[]): GoneCause | undefined {
  if (launch.loader !== undefined) {
    const loader = launch.source ? "source" : "loader";
    return nodePath.length ? (launch.source ? "sourcePath" : "loaderPath") : loader;
  }
  return nodePath.length ? "path" : undefined;
}

/** Judges a standalone daemon host whose home, launch entry and working folder are all gone. It admits
 *  one that holds nothing the update writes. A loader flag or NODE_PATH never proves isolation, so with
 *  either present the verdict is `unbounded` when everything else would admit, and `refuse` otherwise.
 *  This is absence of observed custody at inspection, so both reads must agree; it never stops or
 *  signals the process. */
export function goneStandaloneDaemon(pin: ProcessIdentityRecord | { pid: number }, uid: number, argv: readonly string[],
  cwd: string | undefined, env: NodeJS.ProcessEnv, entry: string, knownLocal = false): GoneVerdict {
  const refused: GoneVerdict = { kind: "refuse" };
  if (knownLocal || !("token" in pin) || !cwd || uid !== process.getuid?.() || !env.HOME || env.NODE_OPTIONS) return refused;
  const launch = daemonLaunch(argv, env), nodePath = nodePathOf(env);
  if (!launch || !nodePath) return refused;
  try {
    const first = inspectDaemon(pin, uid, argv, cwd, env, launch, nodePath, entry);
    if (JSON.stringify(first) !== JSON.stringify(inspectDaemon(pin, uid, argv, cwd, env, launch, nodePath, entry))) return refused;
    const cause = causeOf(launch, nodePath);
    return cause === undefined ? { kind: "admit" } : { kind: "unbounded", cause };
  } catch { return refused; }
}

const CAUSES: Record<GoneCause, string> = {
  source: "it was started from source code",
  loader: "it was started with a custom code loader",
  path: "it was started with its own module search path (NODE_PATH)",
  sourcePath: "it was started from source code and with its own module search path (NODE_PATH)",
  loaderPath: "it was started with a custom code loader and its own module search path (NODE_PATH)",
};

/** The refusal for a host whose loaded code the update cannot bound. The third sentence is left out on the
 *  handover route, where the new package is already installed, which the update's own child marks with
 *  its parent's process number. */
export function unboundedHostRefusal(pin: ProcessIdentityRecord, cause: GoneCause): string {
  const age = startedAgo(pin.token), who = age === undefined ? `process ${pin.pid}` : `process ${pin.pid}, started ${age} ago`;
  const untouched = process.env.COTAL_UPDATE_PARENT ? "" : "No package or connector was installed or replaced. ";
  return `An agent host is still running on this computer (${who}). The Cotal folder it was started with no longer exists and ${CAUSES[cause]}, ` +
    `so this update cannot tell which files it uses. ${untouched}If you no longer need that process, stop it with kill -TERM ${pin.pid}, then run the update again.`;
}

/** True for a host to skip; throws the cause sentence for one that is unbounded; false for any other refusal. */
export function admitGoneDaemon(pin: ProcessIdentityRecord | { pid: number }, uid: number, argv: readonly string[],
  cwd: string | undefined, env: NodeJS.ProcessEnv, entry: string): boolean {
  const verdict = goneStandaloneDaemon(pin, uid, argv, cwd, env, entry);
  if (verdict.kind === "unbounded" && "token" in pin) throw new Error(unboundedHostRefusal(pin, verdict.cause));
  return verdict.kind === "admit";
}
