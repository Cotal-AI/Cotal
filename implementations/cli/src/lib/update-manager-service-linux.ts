import { readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { globalConfigDir } from "@cotal-ai/core";
import {
  canonicalLocalProcessPath, connectorConfigDir, CONNECTOR_WRITE_ENV, executionIdentity, findCotalRoot,
  homeCotalDir, identityPinPath, loadPreparedSpaces, localProcessPathCandidates, MANAGER_PIDFILE, observeServiceStartup, parsePid, parseRecord, readMeshRegistry,
  protectedLocalDirectory, readLocalRecordSource, readProtectedMeshAt, readServiceIdentity, recordedLocalProcessPaths,
  serviceOperationId, type MeshEntry, type ProcessIdentityRecord,
} from "@cotal-ai/workspace";
import { serviceDefinitionStore } from "./service-definitions.js";
import { localServiceRecordSpaces, observeServiceProcess, serviceInstances, serviceInstanceStore } from "./service-instances.js";
import { canonicalStatePath, hasStateReferences, readSupervisorEnvironment, withinStatePath } from "./update-manager-state-linux.js";

type Exclusion = { kind: "excluded"; evidence: { home: string; project: string; process: ProcessIdentityRecord; launchRequestId: string } }
  | { kind: "not-proven"; reason: string };

const notProven = (reason: string): Exclusion => ({ kind: "not-proven", reason });
const sameLifetime = (record: ProcessIdentityRecord | undefined, pin: ProcessIdentityRecord) => record?.pid === pin.pid && record.token === pin.token;

function serviceCoordinates(argv: readonly string[]) {
  const verb = argv.indexOf("__service-manager");
  if (verb < 2 || argv.lastIndexOf("__service-manager") !== verb) return;
  const entryAt = verb - (argv[verb - 1] === "--no-color" ? 2 : 1);
  const entry = argv[entryAt];
  if (!entry || !isAbsolute(entry) || !/\/dist\/cotal\.js$|\/bin\/cotal\.ts$/.test(entry) ||
      argv.slice(1, entryAt).some(arg => arg !== "--max-semi-space-size=1")) return;
  const options = new Map<string, string>();
  for (let i = verb + 1; i < argv.length; i += 2) {
    const key = argv[i]!, value = argv[i + 1];
    if (!key.startsWith("--") || !value || value.startsWith("--") || options.has(key)) return;
    options.set(key, value);
  }
  const root = options.get("--root"), stateDirectory = options.get("--state-directory");
  const space = options.get("--space"), server = options.get("--server");
  if (!root || !stateDirectory || !isAbsolute(root) || !isAbsolute(stateDirectory) || !space || !server) return;
  return { entry, root, stateDirectory, space, server, instanceId: serviceOperationId(options.get("--service-instance")),
    launchRequestId: serviceOperationId(options.get("--launch-request")) };
}

function protectedPidClaim(project: string, space: string, pin: ProcessIdentityRecord): boolean {
  const pidfile = canonicalLocalProcessPath(MANAGER_PIDFILE, { root: project, space });
  protectedLocalDirectory(dirname(pidfile));
  const pid = readLocalRecordSource(pidfile, 128, true), records = readLocalRecordSource(identityPinPath(pidfile), 1024, true);
  if (!pid || parsePid(pid.toString()) !== pin.pid || !records) return false;
  const rows = records.toString().split("\n").filter(line => line.trim()).map(parseRecord);
  return rows.length === 1 && rows[0]?.kind === "record" && sameLifetime(rows[0].record, pin);
}

export function localCustody(pin: ProcessIdentityRecord, entries: readonly MeshEntry[], projects: readonly string[], space: string): boolean {
  if (entries.some(entry => entry.nativeMembers?.some(member => member.role === "manager" && sameLifetime(member.process, pin)))) return true;
  for (const root of projects) {
    const records = recordedLocalProcessPaths(MANAGER_PIDFILE, root);
    if (records.some(record => record.unread)) return true;
    const paths = new Set([...records.map(record => record.path), ...localProcessPathCandidates(MANAGER_PIDFILE, { root, space })]);
    for (const path of paths) {
      const bytes = readLocalRecordSource(path, 128);
      if (!bytes) continue;
      const pid = parsePid(bytes.toString());
      if (pid === undefined || pid === pin.pid) return true;
    }
  }
  return localServiceRecordSpaces().some(space => serviceInstances(space).some(({ record: { value } }) =>
    value.adapter?.name === "manager-service" && (sameLifetime(value.process, pin) ||
      (!value.process && observeServiceProcess(value) === "unresolved-launch"))));
}

/** The roots an update writes: its home, config, connector, runtime and seat folders, its installation
 *  and its project state. A project's state is its `.cotal` folder when `projectState` is `cotal`; the
 *  default also counts the project folder itself. */
export function updateWriteRoots(entry: string, projects: readonly string[], projectState: "folder" | "cotal" = "folder"): string[] {
  const execution = executionIdentity();
  const install = dirname(dirname(execution?.logicalEntry ?? entry));
  const write = process.env[CONNECTOR_WRITE_ENV];
  return [homeCotalDir(), globalConfigDir(), connectorConfigDir(),
    join(process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid!()}`, "cotal"), process.env.COTAL_SEAT_ROOT ?? join(homedir(), ".cotal", "seats"),
    install, entry, dirname(dirname(entry)), dirname(dirname(execution?.loadedEntry ?? entry)), join(dirname(dirname(install)), ".cotal-generations"),
    ...projects.flatMap(root => projectState === "cotal" ? [join(root, ".cotal")] : [root, join(root, ".cotal")]), ...(write ? [write] : [])];
}

export function stateOverlap(own: readonly string[]) {
  const roots = own.map(canonicalStatePath);
  const directoryId = (path: string) => {
    try { const stat = statSync(path, { bigint: true }); return `${stat.dev}:${stat.ino}`; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  };
  const ids = new Set(roots.map(directoryId).filter(Boolean));
  const ancestors = new Set<string>();
  for (const root of roots) {
    for (let current = root; current !== dirname(current); current = dirname(current)) {
      const id = directoryId(current);
      if (id) ancestors.add(id);
    }
  }
  return (path: string) => {
    const clean = path.replace(/ \(deleted\)$/, ""), resolved = canonicalStatePath(clean);
    if (roots.some(root => withinStatePath(root, clean) || withinStatePath(root, resolved) || withinStatePath(resolved, root))) return true;
    const peerId = directoryId(resolved);
    if (peerId && ancestors.has(peerId)) return true;
    for (let current = resolved; current !== dirname(current); current = dirname(current)) {
      if (ids.has(directoryId(current))) return true;
    }
    return false;
  };
}

/** Prove separation only for a live native launch whose independent records still agree. */
export function foreignServiceManagerExclusion(pin: ProcessIdentityRecord | { pid: number }, uid: number,
  argv: readonly string[], cwd: string | undefined, env: NodeJS.ProcessEnv, entry: string,
  entries: readonly MeshEntry[], knownLocal = false): Exclusion {
  if (knownLocal) return notProven("the local census records this Manager");
  if (!("token" in pin) || !cwd || uid !== process.getuid?.() || !env.HOME || env.NODE_OPTIONS || env.NODE_PATH)
    return notProven("process coordinates are incomplete or unsupported");
  let reading = "native launch coordinates";
  try {
    const launch = serviceCoordinates(argv);
    if (!launch) return notProven(reading);
    const proc = `/proc/${pin.pid}`, runtime = `/run/user/${uid}`;
    const root = statSync(`${proc}/root`), self = statSync("/");
    if (root.dev !== self.dev || root.ino !== self.ino || readlinkSync(`${proc}/ns/mnt`) !== readlinkSync("/proc/self/ns/mnt"))
      return notProven("the process filesystem view differs");
    const candidateHome = env.COTAL_HOME || join(env.HOME, ".cotal");
    if (!isAbsolute(candidateHome)) return notProven("the candidate home is relative");
    const home = realpathSync.native(candidateHome);
    protectedLocalDirectory(home);
    const ownHome = canonicalStatePath(homeCotalDir());
    if (withinStatePath(ownHome, home) || withinStatePath(home, ownHome)) return notProven("Cotal homes overlap");

    reading = "local Manager custody";
    const projects = [findCotalRoot(), ...entries.map(row => row.root), ...loadPreparedSpaces().map(row => row.root)];
    if (localCustody(pin, entries, projects, launch.space)) return notProven(reading);

    reading = "foreign mesh registration";
    const mesh = readProtectedMeshAt(home, launch.space);
    if (!mesh || !isAbsolute(mesh.root) || mesh.server !== launch.server) return notProven(reading);
    const project = realpathSync.native(mesh.root);
    if (project !== realpathSync.native(launch.root)) return notProven(reading);
    protectedLocalDirectory(project);
    protectedLocalDirectory(join(project, ".cotal"));

    reading = "foreign controller instance";
    const instances = serviceInstanceStore(launch.space);
    const stateDirectory = instances.readDirectoryAt(home);
    const instance = instances.read(launch.instanceId, home);
    const value = instance?.record.value;
    if (!stateDirectory || stateDirectory !== realpathSync.native(launch.stateDirectory) || !instance || !value ||
      value.instanceId !== launch.instanceId || value.launchRequestId !== launch.launchRequestId || value.state !== "running" ||
      value.adapter?.name !== "manager-service" || value.nativeStopRequired !== true || !sameLifetime(value.process, pin) ||
      observeServiceProcess(value) !== "running") return notProven(reading);

    reading = "foreign controller definition";
    const definitions = serviceDefinitionStore(launch.space);
    const definition = definitions.read(value.definition, home);
    const plan = definition?.record.value.launch;
    if (!definition || definition.record.revision !== value.definitionRevision || plan?.type !== "adapter" ||
      plan.adapter !== "manager-service" || typeof plan.options.root !== "string" || !isAbsolute(plan.options.root) ||
      realpathSync.native(plan.options.root) !== project || (definition.record.value.root &&
        (!isAbsolute(definition.record.value.root) || realpathSync.native(definition.record.value.root) !== project)) ||
      (plan.options.server !== undefined && plan.options.server !== mesh.server)) return notProven(reading);

    reading = "foreign native service receipts";
    const context = { ...launch, stateDirectory };
    const identity = readServiceIdentity(context, pin);
    const retained = value.adapterReadiness?.native;
    const startup = () => observeServiceStartup({ ...context, definition: value.definition,
      definitionRevision: value.definitionRevision, options: plan.options, process: pin, signal: new AbortController().signal }, "manager-serving");
    const ready = startup();
    if (!identity || (retained && (retained.endpoint !== identity.native.endpoint || retained.instanceId !== identity.native.instanceId ||
      retained.owner !== identity.native.principal.owner || retained.actor !== identity.native.principal.actor ||
      retained.lifecycleUid !== identity.native.principal.uid)) || ready.state !== "ready")
      return notProven(reading);
    reading = "foreign project PID claim";
    if (!protectedPidClaim(project, launch.space, pin)) return notProven(reading);

    reading = "effective state paths or kernel references overlap";
    const overlaps = stateOverlap(updateWriteRoots(entry, projects));
    if ([home, project, join(project, ".cotal"), stateDirectory, join(env.XDG_CONFIG_HOME?.trim() || join(env.HOME, ".config"), "cotal"),
      join(env.XDG_RUNTIME_DIR || runtime, "cotal"), env.COTAL_SEAT_ROOT ?? join(env.HOME, ".cotal", "seats"), launch.entry,
      dirname(dirname(launch.entry)), env[CONNECTOR_WRITE_ENV], cwd, readlinkSync(`${proc}/exe`)].some(path => path && overlaps(path)) ||
      hasStateReferences(proc, overlaps)) return notProven(reading);

    reading = "custody changed during inspection";
    const registry = readMeshRegistry();
    // Validate the same launch on each read. The observer timestamps the read itself.
    const confirmedReady = startup();
    if (instances.read(launch.instanceId, home)?.hash !== instance.hash || definitions.read(value.definition, home)?.hash !== definition.hash ||
      JSON.stringify(readProtectedMeshAt(home, launch.space)) !== JSON.stringify(mesh) ||
      JSON.stringify(readServiceIdentity(context, pin)) !== JSON.stringify(identity) ||
      confirmedReady.state !== "ready" || !sameLifetime(confirmedReady.process, ready.process) ||
      registry.unusable.length || JSON.stringify(registry.entries) !== JSON.stringify(entries) ||
      JSON.stringify([findCotalRoot(), ...registry.entries.map(row => row.root), ...loadPreparedSpaces().map(row => row.root)]) !== JSON.stringify(projects) ||
      !protectedPidClaim(project, launch.space, pin) || localCustody(pin, entries, projects, launch.space)) return notProven(reading);
    const currentUid = /^Uid:\s+\d+\s+(\d+)\s+/m.exec(readFileSync(`${proc}/status`, "utf8"))?.[1];
    if (currentUid !== String(uid) || readlinkSync(`${proc}/cwd`) !== cwd || realpathSync.native(candidateHome) !== home ||
      JSON.stringify(readSupervisorEnvironment(pin.pid)) !== JSON.stringify(env) ||
      readFileSync(`${proc}/cmdline`, "utf8").split("\0").filter(Boolean).join("\0") !== argv.join("\0")) return notProven(reading);
    const stat = readFileSync(`${proc}/stat`, "utf8"), fields = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/);
    if (fields[19] !== pin.token || /^[ZXx]$/.test(fields[0] ?? "")) return notProven(reading);
    return { kind: "excluded", evidence: { home, project, process: pin, launchRequestId: launch.launchRequestId } };
  } catch { return notProven(reading); }
}
