import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { assertLifecycleToken } from "@cotal-ai/core";
import {
  assertRecordIdentity, brokerAddressKey, commandIsCotalSupervisor, identityRecord,
  MANAGER_PIDFILE, readMeshRegistry, readProcessCommand, recordedLocalProcessPaths,
  probeLiveness, readProcessRecord, spaceKey, spaceSegment, type ProcessIdentityRecord,
  localProcessPathCandidates, verifyIdentityPin, homeCotalDir, loadMeshes, stackJournalPath,
} from "@cotal-ai/workspace";
import { STACK_ADAPTER, STACK_DEFINITION } from "./stack-journal.js";
import { entryScript } from "../seed/paths.js";
import { observeServiceProcess, serviceInstances } from "./service-instances.js";
import { isCliEntry, supervisorInstallScope, supervisorProcessUid } from "./manager-proc.js";
import { mappedManagerInstallScope } from "./update-manager-install-linux.js";
import { readSupervisorEnvironment, supervisorStateIsSeparate } from "./update-manager-state-linux.js";
import { foreignServiceManagerExclusion } from "./update-manager-service-linux.js";
import { admitGoneDaemon } from "./update-manager-daemon-linux.js";
import { UpdateCensusRefusal } from "./update-census-refusal.js";
import { processStartTime } from "./update-manager-age-linux.js";
import { serviceDefinitionStore } from "./service-definitions.js";

/** Read-only update admission: skip roots that do not stat, or saved broker definitions
 * whose journal and config both do not stat. This does not authorize shutdown or record removal. */
export function skipUpdateStack(root: string, space: string): boolean {
  if (!existsSync(root)) return true;
  try {
    const native = loadMeshes().find(entry => entry.space === space && entry.origin === "up");
    if (native && !existsSync(native.root)) return true;
    const launch = serviceDefinitionStore(space).read(STACK_DEFINITION.broker)?.record.value.launch;
    return launch?.type === "adapter" && launch.adapter === STACK_ADAPTER.broker &&
      typeof launch.options.root === "string" && typeof launch.options.config === "string" &&
      !existsSync(stackJournalPath(launch.options.root)) && !existsSync(launch.options.config);
  } catch { return false; }
}

export interface OwnUpdateManager {
  readonly ownership?: "own";
  readonly pid: number;
  readonly root: string;
  readonly space: string;
  readonly server: string;
  readonly instanceId: string;
  readonly process?: ProcessIdentityRecord;
}

export interface ForeignUpdateManager {
  readonly ownership: "foreign";
  readonly pid: number;
  readonly root: string;
  readonly space: string;
  readonly server?: undefined;
  readonly instanceId?: undefined;
  readonly process: ProcessIdentityRecord;
}

export type UpdateManager = OwnUpdateManager | ForeignUpdateManager;

function isOwnManager(manager: UpdateManager): manager is OwnUpdateManager {
  return manager.ownership !== "foreign";
}

/** What one local-root selection observed. `unreadable` means the census did not complete, so the
 *  empty list is not evidence that this installation runs no local Manager, and a caller that acts
 *  on local roots says so rather than reporting the silence of a folder whose records agree. */
export interface OwnManagerSelection {
  readonly managers: OwnUpdateManager[];
  readonly census: "read" | "unreadable";
  readonly reason?: string;
}

/**
 * The local Managers of this installation that `target` names, by space, broker address and
 * instance. A census this update cannot complete selects none and says so: the update's own steps
 * over local roots are additions to it, and neither starts by failing the command.
 *
 * A raw credential target selects none. `--creds` names one off-registry mesh by its file, and
 * `localUpdateManagers` reads no such flag, so every locally owned Manager would come back for a
 * target that named none of them.
 *
 * `on` is the instance id the caller resolved from `--on`, which takes a manager's name or host on
 * a user-auth mesh. The raw selector matches no `instanceId`, so comparing it directly returned
 * nothing for a selector the command supports. The resolver lives in the command layer and is
 * passed in: importing it here closed a module cycle through `manager-choice` to `transient`,
 * `broker-store-health`, `down` and `service-set-stop`, which imports this file's neighbour
 * `stack-journal` at its top level.
 */
export function selectOwnManagers(target: Record<string, unknown>, on: string | undefined): OwnManagerSelection {
  if (typeof target.creds === "string") return { managers: [], census: "read" };
  let observed: UpdateManager[];
  try {
    observed = localUpdateManagers(on === undefined ? target : { ...target, on });
  } catch (error) {
    return { managers: [], census: "unreadable", reason: error instanceof Error ? error.message : String(error) };
  }
  // An address `brokerAddressKey` cannot take apart has no key, and two of those compared directly
  // matched each other, so an asked-for address that cannot be compared selects no Manager.
  const asked = typeof target.server === "string" ? brokerAddressKey(target.server) : undefined;
  return {
    census: "read",
    managers: observed.filter((m): m is OwnUpdateManager => {
      if (!isOwnManager(m)) return false;
      if (typeof target.space === "string" && m.space !== target.space) return false;
      if (typeof target.server === "string" && (asked === undefined || brokerAddressKey(m.server) !== asked)) return false;
      if (on !== undefined && m.instanceId !== on) return false;
      return true;
    }),
  };
}

const mappedInstallManagers = new WeakSet<UpdateManager>();

/** Whether the install census proved custody through the native mapping alone. */
export function isMappedInstallManager(manager: UpdateManager): boolean {
  return mappedInstallManagers.has(manager);
}

function blocked(detail: string, detailAdvice?: string): never {
  const what = `local Manager continuity cannot be established: ${detail}`;
  const advice = "inspect the named local process and restore its identity record before retrying; no Manager instance was guessed";
  throw new UpdateCensusRefusal(what, `${what}; ${detailAdvice === undefined ? "" : `${detailAdvice}; `}${advice}`);
}

/** Read identity coordinates only. Unlike startup readers this never migrates or creates state. */
export function readUpdateManagerIdentity(root: string, space: string): string {
  const files = [join(root, ".cotal", `remote-manager.${spaceKey(space)}.json`),
    join(root, ".cotal", spaceSegment(space), "manager-instance.json"),
    join(root, ".cotal", "auth", `manager-instance.${spaceKey(space)}.json`)];
  const found: string[] = [];
  for (const file of files) {
    let stat;
    try { stat = lstatSync(file); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; return blocked(`cannot inspect ${file}`); }
    if (!stat.isFile() || stat.isSymbolicLink()) blocked(`identity is not a regular file: ${file}`);
    let value: { v?: unknown; instanceId?: unknown; space?: unknown; lifecycleUid?: unknown; identities?: Record<string, unknown>; serveIdentity?: unknown };
    try { value = JSON.parse(readFileSync(file, "utf8")); }
    catch { return blocked(`unreadable identity ${file}`); }
    if (!value || typeof value.instanceId !== "string" || value.space !== undefined && value.space !== space) blocked(`invalid identity ${file}`);
    const identity = (input: unknown): boolean => {
      const key = input as { id?: unknown; seed?: unknown } | null;
      return Boolean(key && typeof key.id === "string" && key.id && typeof key.seed === "string" && key.seed);
    };
    if (file === files[0]) {
      if (value.v !== 1 || value.space !== space || typeof value.lifecycleUid !== "string" || !value.identities || !["supervisor", "executor", "serve", "goalWriter", "sessionLedger"].every(key => identity(value.identities![key]))) blocked(`invalid remote identity ${file}`);
    } else if (!identity(value.serveIdentity)) blocked(`invalid local identity ${file}`);
    try { assertLifecycleToken(value.instanceId); } catch { return blocked(`invalid instance ID in ${file}`); }
    found.push(value.instanceId);
  }
  if (!found.length) blocked(`missing identity for space ${space} in ${root}: expected ${files.join(" or ")}`);
  if (new Set(found).size !== 1) blocked(`conflicting identities in ${files.join(", ")}`);
  return found[0]!;
}

function option(argv: readonly string[], key: string): string | undefined {
  const index = argv.indexOf(`--${key}`);
  return index >= 0 ? argv[index + 1] : argv.find(value => value.startsWith(`--${key}=`))?.slice(key.length + 3);
}

/** Render the pinned Linux start time using the kernel's clock frequency, without requiring ps. */
function managerStarted(token: string | undefined): string {
  if (token === undefined) return "unavailable (no process creation pin)";
  try {
    return `${processStartTime(token).toISOString()} (approximate, start token ${token})`;
  } catch {
    return `unavailable (start token ${token} clock ticks since boot)`;
  }
}

function unprovenManagerEntry(pid: number, uid: number, pin: ProcessIdentityRecord | { pid: number }, argv: string[]): never {
  const verb = argv.find(arg => ["supervise", "__daemon-manager", "__service-manager", "__machine-manager"].includes(arg));
  const what = `local Manager continuity cannot be established: Manager pid ${pid}, user ${uid}, verb ${verb} has no proven CLI entry and may hold this installation's state; started ${managerStarted("token" in pin ? pin.token : undefined)}`;
  throw new UpdateCensusRefusal(what, `${what}; confirm this is still the named process, then stop it through its original host or run \`kill -TERM ${pid}\` as user ${uid} and retry once it exits; stopping it can end its running seats; no Manager instance was guessed`);
}

/** Local records pin a Manager before an exchange, including hosts without a process-table census. */
export function recordedUpdateManagers(
  flags: { space?: unknown; server?: unknown; on?: unknown } = {},
  installedEntry: string = entryScript(),
): OwnUpdateManager[] {
  const registry = readMeshRegistry();
  if (registry.unusable.length) throw registry.unusable[0];
  const result = new Map<string, OwnUpdateManager>();
  const ownEntry = realpathSync(installedEntry);
  const ownUid = process.getuid?.() ?? 0;
  const add = (root: string, space: string, server: string, process: ProcessIdentityRecord) => {
    if (typeof flags.server === "string" && brokerAddressKey(flags.server) !== brokerAddressKey(server)) return;
    if (assertRecordIdentity(process).kind !== "match") blocked(`Manager pid ${process.pid} changed before its record read`);
    const command = readProcessCommand(process.pid);
    if (command.kind === "gone") return;
    // A Manager that loaded another installation keeps its files when this one is replaced, so it
    // is no custody of this update. The process census applies the same rule.
    if (command.kind === "command" && supervisorInstallScope(process.pid, ownUid, command.command, ownEntry) === "foreign") return;
    const instanceId = readUpdateManagerIdentity(root, space);
    if (typeof flags.on === "string" && flags.on !== instanceId) return;
    const key = JSON.stringify([brokerAddressKey(server) ?? server, space, instanceId]);
    const previous = result.get(key);
    if (previous && (previous.pid !== process.pid || previous.root !== root)) blocked(`conflicting live records for Manager ${instanceId}`);
    result.set(key, { pid: process.pid, root, space, server, instanceId, process });
  };
  for (const entry of registry.entries) {
    if (skipUpdateStack(entry.root, entry.space)) {
      console.log(`  ${entry.space}: folder is gone; leaving its processes untouched, continuity not checked`);
      continue;
    }
    if (typeof flags.space === "string" && flags.space !== entry.space || typeof flags.server === "string" && brokerAddressKey(flags.server) !== brokerAddressKey(entry.server)) continue;
    const paths = new Map(recordedLocalProcessPaths(MANAGER_PIDFILE, entry.root).map(row => [row.path, row]));
    for (const path of localProcessPathCandidates(MANAGER_PIDFILE, { root: entry.root, space: entry.space })) {
      if (!paths.has(path)) paths.set(path, { path, ...(basename(path) === "manager.pid" && registry.entries.filter(row => row.root === entry.root).length > 1 ? {} : { space: entry.space }) });
    }
    for (const row of paths.values()) {
      if (row.unread) blocked(`${row.path}: ${row.unread}`);
      if (row.space && row.space !== entry.space) continue;
      const record = readProcessRecord(row.path, commandIsCotalSupervisor);
      if (record.state === "unknown" || record.state === "unattributable") blocked(`unresolved process record ${row.path}`);
      if (record.state !== "alive") continue;
      if (!row.space) blocked(`Manager record ${row.path} has no proven space`);
      const pin = verifyIdentityPin(row.path);
      if (pin.kind !== "match" || pin.record.pid !== record.pid) blocked(`Manager record ${row.path} has no matching process creation identity`);
      add(entry.root, entry.space, entry.server, pin.record);
    }
    for (const row of serviceInstances(entry.space)) {
      const instance = row.record.value;
      const definition = serviceDefinitionStore(entry.space).read(instance.definition)?.record.value;
      if (definition?.launch.type !== "adapter" || definition.launch.adapter !== "manager-service") continue;
      const state = observeServiceProcess(instance);
      if (["unreadable", "unresolved-launch", "members-running"].includes(state)) blocked(`unresolved Manager service ${instance.instanceId}`);
      if (state !== "running" || !instance.process) continue;
      const root = definition.root ?? definition.launch.options.root;
      if (typeof root !== "string") blocked(`Manager service ${instance.instanceId} has no root`);
      const server = definition.launch.options.server;
      add(root, entry.space, typeof server === "string" ? server : entry.server, instance.process);
    }
  }
  return [...result.values()];
}

function addProcessTableSupervisors(pids: Set<number>): void {
  // `ps` is missing from slim images and narrow PATHs; /proc is always there.
  let entries: string[];
  try { entries = readdirSync("/proc"); }
  catch { blocked("the process table could not be listed"); }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    let command: string;
    try { command = readFileSync(`/proc/${entry}/cmdline`, "utf8").split("\0").filter(Boolean).join(" "); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ESRCH") continue;
      try { if (supervisorProcessUid(Number(entry)) !== process.getuid?.()) continue; }
      catch { blocked(`cannot read process owner for pid ${entry}, user unavailable`); }
      blocked(`cannot read the command of pid ${entry}`);
    }
    if (commandIsCotalSupervisor(command) || /(?:^|\s)__machine-manager(?:\s|$)/.test(command)) pids.add(Number(entry));
  }
}

/** Install-wide candidates, independent of the selected mesh. Records supply roots, not liveness. */
export function localUpdateManagers(
  flags: { space?: unknown; server?: unknown; on?: unknown } = {},
  installedEntry: string = entryScript(),
  onSkippedLiveManager?: () => void,
  daemonOwnsHostedManagers = false,
): UpdateManager[] {
  if (process.platform !== "linux") return recordedUpdateManagers(flags, installedEntry);
  const registry = readMeshRegistry();
  if (registry.unusable.length) throw registry.unusable[0];
  const entries = registry.entries;
  const matches = (space: string, server: string) =>
    (typeof flags.space !== "string" || flags.space === space) &&
    (typeof flags.server !== "string" || brokerAddressKey(flags.server) === brokerAddressKey(server));
  const known = new Map<number, { root: string; space: string; server: string }>();
  for (const entry of entries) {
    if (skipUpdateStack(entry.root, entry.space)) {
      console.log(`  ${entry.space}: folder is gone; leaving its processes untouched, continuity not checked`);
      continue;
    }
    if (!matches(entry.space, entry.server)) continue;
    for (const path of recordedLocalProcessPaths(MANAGER_PIDFILE, entry.root)) {
      if (path.space && typeof flags.space === "string" && path.space !== flags.space) continue;
      if (path.unread) blocked(`${path.path}: ${path.unread}`);
      const record = readProcessRecord(path.path, commandIsCotalSupervisor);
      if (record.state === "unknown" || record.state === "unattributable") blocked(`unresolved process record ${path.path}`);
      if (record.state === "alive" && path.space) {
        const owner = entries.find(candidate => candidate.space === path.space);
        if (!owner) blocked(`Manager pid ${record.pid} in ${path.path} has no registered broker for ${path.space}`);
        known.set(record.pid, { root: entry.root, space: path.space, server: owner.server });
      }
    }
    for (const row of serviceInstances(entry.space)) {
      const instance = row.record.value;
      const definition = serviceDefinitionStore(entry.space).read(instance.definition)?.record.value;
      if (definition?.launch.type !== "adapter" || definition.launch.adapter !== "manager-service") continue;
      const state = observeServiceProcess(instance);
      if (["unreadable", "unresolved-launch", "members-running"].includes(state)) blocked(`unresolved Manager service ${instance.instanceId} in ${entry.space}`);
      if (state !== "running" || !instance.process) continue;
      const root = definition.root ?? definition.launch.options.root;
      if (typeof root !== "string") blocked(`Manager service ${instance.instanceId} has no root`);
      const server = definition.launch.options.server;
      known.set(instance.process.pid, { root, space: entry.space, server: typeof server === "string" ? server : entry.server });
    }
  }
  const pids = new Set(known.keys());
  addProcessTableSupervisors(pids);
  const ownEntry = realpathSync(installedEntry);
  const result = new Map<string, UpdateManager>();
  for (const pid of pids) {
    if (process.platform === "linux" && process.getuid) {
      try {
        const uid = supervisorProcessUid(pid);
        if (uid !== process.getuid()) {
          const command = readProcessCommand(pid);
          if (command.kind === "gone") continue;
          if (command.kind !== "command" || supervisorInstallScope(pid, uid, command.command, ownEntry) !== "local") continue;
        }
      }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; blocked(`cannot inspect process owner for pid ${pid}`); }
    }
    const pin = identityRecord(pid);
    const command = readProcessCommand(pid);
    if (command.kind === "gone") continue;
    if (command.kind !== "command") blocked(`cannot read argv for Manager pid ${pid}`);
    let uid: number;
    try { uid = supervisorProcessUid(pid); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      blocked(`cannot inspect process owner for Manager pid ${pid}, user unavailable`, "stop it through its original host before retrying");
    }
    let argv = command.command.split(/\s+/), cwd: string | undefined;
    let env: NodeJS.ProcessEnv = {};
    if (process.platform === "linux") {
      try {
        argv = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean);
        cwd = readlinkSync(`/proc/${pid}/cwd`);
        env = readSupervisorEnvironment(pid);
      } catch {
        try {
          const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
          if (stat.slice(stat.lastIndexOf(")")).startsWith(") Z ")) continue;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === "ENOENT" || code === "ESRCH" || probeLiveness(pid) === "dead") continue;
        }
        blocked(`cannot read launch coordinates for Manager pid ${pid}, user ${uid}, verb supervise`, `stop it through its original host or run \`kill -TERM ${pid}\` as user ${uid} before retrying`);
      }
    }
    if (process.platform === "linux" && !argv.some(arg => ["supervise", "__daemon-manager", "__service-manager", "__machine-manager"].includes(arg))) continue;
    const hostedHome = argv.includes("__machine-manager") ? option(argv, "session-directory") : undefined;
    // The verified daemon selects its child, including while its process and registration change.
    if (daemonOwnsHostedManagers && hostedHome && uid === process.getuid?.()) {
      try { if (realpathSync(hostedHome) === realpathSync(homeCotalDir())) continue; }
      catch { /* Without proof, keep checking installation and process ownership below. */ }
    }
    let loaded = false;
    for (const arg of argv) {
      if (!isAbsolute(arg) && !cwd) continue;
      try { if (realpathSync(isAbsolute(arg) ? arg : resolve(cwd!, arg)) === ownEntry) loaded = true; } catch { /* Non-path argv is not install evidence. */ }
    }
    if (!loaded) {
      if (supervisorInstallScope(pid, uid, command.command, ownEntry) === "foreign") continue;
      // A different resolvable cotal entry is affirmative evidence of another installation.
      const other = argv.some(arg => {
        if (!isAbsolute(arg) && !cwd) return false;
        try { const path = realpathSync(cwd ? resolve(cwd, arg) : arg); return path !== ownEntry && isCliEntry(path); }
        catch { return false; }
      });
      if (other) continue;
      const mapped = process.platform === "linux" ? mappedManagerInstallScope(pin, argv, ownEntry) : "unknown";
      if (mapped === "foreign") continue;
      if (mapped !== "local" && !known.has(pid) && supervisorStateIsSeparate(pin, uid, argv, cwd, env, ownEntry, entries.map(entry => entry.root))) continue;
      if (mapped !== "local" && !known.has(pid) && admitGoneDaemon(pin, uid, argv, cwd, env, ownEntry)) continue;
      if (mapped !== "local" && argv.includes("__service-manager") &&
        foreignServiceManagerExclusion(pin, uid, argv, cwd, env, ownEntry, entries, known.has(pid)).kind === "excluded") continue;
      if (mapped !== "local") unprovenManagerEntry(pid, uid, pin, argv);
    }
    const recorded = known.get(pid);
    const hostedSpace = option(argv, "space");
    const launchedRoot = hostedHome && hostedSpace ? join(hostedHome, "daemon", spaceSegment(hostedSpace), "manager") : option(argv, "root") ?? recorded?.root ?? cwd;
    const root = launchedRoot && (isAbsolute(launchedRoot) ? launchedRoot : cwd ? resolve(cwd, launchedRoot) : undefined);
    const space = option(argv, "space") ?? env.COTAL_SPACE ?? recorded?.space;
    if (space && typeof flags.space === "string" && flags.space !== space) continue;
    if (!root || !space || !isAbsolute(root)) blocked(`Manager pid ${pid} has no proven absolute root or space`);
    if ("token" in pin && assertRecordIdentity(pin).kind === "gone") continue;
    if (!("token" in pin) || assertRecordIdentity(pin).kind !== "match") blocked(`Manager pid ${pid} changed or has no process creation identity`);
    // Compare every registered root, not just the selected space. Never read another home's
    // identity or infer its broker from an unrelated entry with the same space name.
    let canonicalRoot: string;
    try { canonicalRoot = realpathSync(root); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") blocked(`cannot resolve Manager root ${root}`);
      canonicalRoot = resolve(root);
    }
    const ownedRoot = entries.some(entry => {
      try {
        const registered = realpathSync(entry.root);
        const nested = relative(registered, canonicalRoot);
        return nested === "" || nested !== ".." && !nested.startsWith(`..${sep}`) && !isAbsolute(nested);
      }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") blocked(`cannot resolve registered root ${entry.root}`);
        return resolve(entry.root) === canonicalRoot;
      }
    });
    let ownHostedHome = false;
    if (hostedHome) {
      try { ownHostedHome = realpathSync(hostedHome) === realpathSync(homeCotalDir()); }
      catch { blocked(`cannot resolve machine Manager session directory ${hostedHome}`); }
    }
    if (!ownedRoot && !recorded && !ownHostedHome) {
      result.set(JSON.stringify([pid, pin.token]), { ownership: "foreign", pid, root: canonicalRoot, space, process: pin });
      continue;
    }
    if (skipUpdateStack(root, space)) { onSkippedLiveManager?.(); continue; }
    const entry = entries.find(value => value.space === space);
    const server = option(argv, "server") ?? env.COTAL_SERVER ?? recorded?.server ?? entry?.server;
    if (!server) blocked(`Manager pid ${pid}, root ${root}, space ${space} has no broker address`);
    if (!matches(space, server)) continue;
    if ("token" in pin && assertRecordIdentity(pin).kind === "gone") continue;
    if (!("token" in pin) || assertRecordIdentity(pin).kind !== "match") blocked(`Manager pid ${pid} changed or has no process creation identity`);
    const instanceId = readUpdateManagerIdentity(root, space);
    if (typeof flags.on === "string" && instanceId !== flags.on) continue;
    const candidate: OwnUpdateManager = { pid, root, space, server, instanceId, process: pin };
    if (!loaded) mappedInstallManagers.add(candidate);
    result.set(JSON.stringify([pid, pin.token]), candidate);
  }
  return [...result.values()];
}
