import { accessSync, closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, rmdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { acquireLock, acquireLockAsync, inspectLock, type HeldLock } from "@cotal-ai/core";
import { codeSpan, CommandFailure, isCommandFailure, oneLine, readLocalRecordSource, shellPath } from "@cotal-ai/workspace";
import { checkDir, daemonUnitName, EndpointRefusal, type DaemonPaths } from "./endpoint.js";
import { daemonCommandCopy } from "./guidance.js";
import { recordedSourceIdentity, recordedSystemdArgv } from "./install-identity.js";
import { submitSystemdUnitControl, systemdUserUnitDirectory } from "./install-cli-helpers.js";
import { processBirth, readLifetimeRecord } from "./lifetime.js";
import { registeredServiceSpaces } from "./service-records.js";
import { readReceipt } from "./install-receipt.js";
import type { UnitReceipt } from "./install.js";
import { serviceLogCommand, toldStartFailure } from "./worker-startup-report.js";
import { isLinuxServiceNode, linuxServiceNodePath, matchingLinuxServiceNode, OTHER_SERVICE_NODE, retainLinuxServiceNode, serviceNodeProblem, verifyLinuxServiceNode } from "./service-node.js";

/** The Node that the recorded service starts with, for display, and whether it is Cotal's own copy. */
export function recordedServiceNode(paths: Pick<DaemonPaths, "state">): { readonly path: string; readonly own: boolean } | undefined {
  if (process.platform !== "linux") return undefined;
  try {
    const path = recordedSystemdArgv(readLocalRecordSource(readReceipt(paths)!.unitPath, 64 * 1024, true)!.toString("utf8"))[0]!;
    return { path, own: isLinuxServiceNode(paths.state, path) };
  } catch { return undefined; }
}

export function recoverLinuxServiceNode(state: string, unitPath: string): void {
  const node = recordedSystemdArgv(readFileSync(unitPath, "utf8"))[0]!;
  if (isLinuxServiceNode(state, node)) retainLinuxServiceNode(state, node);
}

/** What else an uninstall removes, and how to get it back: the registrations that `register` made. Undefined without one. The sign-in, the spaces
 *  this computer hosts and the records of their agents stay. */
export function removedRegistrations(home: string, daemonHome?: string): string | undefined {
  const spaces = registeredServiceSpaces(home);
  if (!spaces.length) return undefined;
  const run = (mode: string) => spaces.map(space => codeSpan(daemonCommandCopy(mode, daemonHome, [["--space", space]]))).join(" and ");
  return `That also removes this computer's registration in ${spaces.map(space => oneLine(space)).join(" and ")}. To get it back, run ${run("register")}, have it approved again, then run ${run("service-connect")}.`;
}

/** Why the recorded service can't start: the copy of Node that it was set up with doesn't run by itself. Nothing when the copy runs, when it
 *  can't be told, or when the service has no such copy. */
export function brokenServiceNode(state: string, receipt: UnitReceipt | undefined, daemonHome?: string): (CommandFailure & { readonly remedy: string }) | undefined {
  if (process.platform !== "linux" || !receipt || (receipt.mechanism ?? "systemd-user") !== "systemd-user") return undefined;
  let node: string;
  try {
    node = recordedSystemdArgv(readLocalRecordSource(receipt.unitPath, 64 * 1024, true)!.toString("utf8"))[0]!;
    if (!matchingLinuxServiceNode(state, node)) return undefined;
  } catch { return undefined; }
  const problem = serviceNodeProblem(node);
  if (!problem?.sure) return undefined;
  const removed = removedRegistrations(daemonHome ?? dirname(state), daemonHome);
  const remedy = `${OTHER_SERVICE_NODE}, then run ${codeSpan(`${daemonCommandCopy("uninstall", daemonHome, ["--yes"])} && ${daemonCommandCopy("install", daemonHome)}`)}.${removed ? ` ${removed}` : ""}`;
  return Object.assign(new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", `The background service can't start with the Node.js that it was set up with. ${problem.said}`, { remedy }), { remedy });
}

/** Refuse an installed service whose own Node doesn't run. It can't start, so calling it installed would be wrong. A service that runs proves more
 *  than this look: the person can have told systemd where the libraries are. */
export function assertServiceNodeRuns(paths: DaemonPaths, receipt: UnitReceipt | undefined, daemonHome?: string): true {
  const live = readLifetimeRecord(paths.lock);
  if (live?.start && processBirth(live.pid) === live.start) return true;
  const broken = brokenServiceNode(paths.state, receipt, daemonHome);
  if (broken) throw broken;
  return true;
}

/** Start the unit that an install just wrote. A start that isn't confirmed says why the service ended, or where its log is. */
export function startNewService(paths: Pick<DaemonPaths, "state">, unit: string): void {
  const began = Date.now();
  try { submitSystemdUnitControl("start", unit); }
  catch (error) {
    if (!(error instanceof CommandFailure)) throw error;
    throw toldStartFailure(paths, unit, began) ?? new CommandFailure(error.outcome, error.code, error.message, { target: error.target, remedy: serviceLogCommand(unit) });
  }
}

/** Which plan reads the home: real recovery with the lock it holds and its listing under it, or the install dry run, with the
 *  command's read of the home when it has one. */
export type HomeRead = HeldRead | { readonly dryRun: true; readonly snapshot?: HomeSnapshot };
/** The read under the repair lock: the lock it holds, the identity of the folder it hardened, and that folder's one
 *  listing, taken through the hardened descriptor. */
export type HeldRead = { readonly held: HeldLock; readonly identity: HomeIdentity; readonly entries: readonly string[] };
/** A folder's device and inode. */
export type HomeIdentity = { readonly dev: bigint; readonly ino: bigint };
/** The daemon home as one read found it. A directory this account owns and can list carries its identity, its mode and its
 *  entries, listed once through a descriptor opened without following a link. */
export type HomeSnapshot =
  | { readonly kind: "absent" }
  | { readonly kind: "symlink" }
  | { readonly kind: "not-directory" }
  | { readonly kind: "foreign"; readonly uid: number }
  | { readonly kind: "not-listable"; readonly mode: number }
  | ({ readonly kind: "dir"; readonly mode: number; readonly entries: readonly string[] } & HomeIdentity);
/** A snapshot refuseHome let through. */
export type UsableHome = Extract<HomeSnapshot, { kind: "absent" | "dir" }>;
/** The folder hardenHome set to 0700: its descriptor, kept open for the check under the lock, its identity, and the mode it
 *  was found at, or undefined for a folder it created. */
export type HardenedHome = { readonly fd: number; readonly found: number | undefined } & HomeIdentity;

const DIRECTORY_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const LOCK = "service-repair.lock";
const four = (mode: number) => mode.toString(8).padStart(4, "0");
const same = (a: HomeIdentity, b: HomeIdentity) => a.dev === b.dev && a.ino === b.ino;
export const changedHome = (state: string) => new CommandFailure("refused", "CONFLICT", `${state} changed after it was read; nothing was changed`);

/** Read the daemon home once: lstat without following a link and, for a directory this account owns, open it without
 *  following a link, check the descriptor is that directory, and list it once through the descriptor. */
export function snapshotHome(state: string): HomeSnapshot {
  const st = lstatSync(state, { bigint: true, throwIfNoEntry: false });
  if (!st) return { kind: "absent" };
  if (st.isSymbolicLink()) return { kind: "symlink" };
  if (!st.isDirectory()) return { kind: "not-directory" };
  if (st.uid !== BigInt(process.geteuid!())) return { kind: "foreign", uid: Number(st.uid) };
  const mode = Number(st.mode & 0o777n);
  let fd: number;
  try { fd = openSync(state, DIRECTORY_FLAGS); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EACCES" || code === "EPERM") return { kind: "not-listable", mode };
    throw changedHome(state);
  }
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!same(opened, st)) throw changedHome(state);
    return { kind: "dir", dev: st.dev, ino: st.ino, mode, entries: readdirSync(`/proc/self/fd/${fd}`).sort() };
  } finally { closeSync(fd); }
}

/** The refusal for a daemon home this account cannot list. It names the path and the mode found, and never changes it. */
export function unlistableHome(state: string, mode: number): CommandFailure {
  return new CommandFailure("refused", "CONFLICT", `${state} has mode ${four(mode)} and this account can't list it; nothing was changed`, {
    remedy: `run ${codeSpan(`chmod 700 ${shellPath(state)}`)}, then rerun`,
  });
}

/** Refuse, before any change, a home that is a symbolic link, not a directory, owned by another account, or one this account
 *  cannot list. The link remedy also makes sense in the desktop app, which hides the path in the message. */
export function refuseHome(state: string, snapshot: HomeSnapshot): UsableHome {
  if (snapshot.kind === "symlink") throw new CommandFailure("refused", "CONFLICT", `${state} is a symbolic link, not a daemon folder; nothing was changed`, {
    remedy: 'In your Cotal folder, "daemon" is a link. Put the real folder back in its place, or remove the link if that folder is gone, then try again.',
  });
  if (snapshot.kind === "not-directory") throw new CommandFailure("refused", "CONFLICT", `${state} exists and is not a directory; nothing was changed`);
  if (snapshot.kind === "foreign") throw new CommandFailure("refused", "CONFLICT", `${state} is owned by uid ${snapshot.uid}, not this account (uid ${process.geteuid!()}); nothing was changed`);
  if (snapshot.kind === "not-listable") throw unlistableHome(state, snapshot.mode);
  return snapshot;
}

/** Whether two reads of the home found the same folder, or both found none. */
export function sameHome(a: UsableHome, b: UsableHome): boolean {
  return a.kind === "absent" ? b.kind === "absent" : b.kind === "dir" && same(a, b);
}

/** Preview hardening only for the same listable home the plan read. The Node store keeps its own checks. */
export function checkRecordedInstallHome(state: string, snapshot?: UsableHome): void {
  try { checkDir(state); }
  catch (error) {
    if (!(error instanceof EndpointRefusal) || error.code !== "DIR_WRONG_MODE") throw error;
    const read = snapshot ?? snapshotHome(state);
    const named = lstatSync(state, { bigint: true, throwIfNoEntry: false });
    if (read.kind !== "dir" || !named?.isDirectory() || named.uid !== BigInt(process.geteuid!()) || !same(read, named)) throw error;
  }
}

/** Set the folder a snapshot read to 0700, through a descriptor opened without following a link, only while that descriptor
 *  and an lstat of the path both still name it. A home read absent is created: its parents as mkSecretDir creates them and
 *  the leaf without recursion, then opened and checked the same way. Undefined when another process created it first. */
export function hardenHome(state: string, snapshot: UsableHome): HardenedHome | undefined {
  let expected: HomeIdentity, found: number | undefined;
  if (snapshot.kind === "absent") {
    mkdirSync(dirname(state), { recursive: true, mode: 0o700 });
    try { mkdirSync(state, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") return undefined; throw error; }
    const created = lstatSync(state, { bigint: true });
    if (!created.isDirectory()) throw changedHome(state);
    expected = created;
  } else { expected = snapshot; found = snapshot.mode; }
  let fd: number;
  try { fd = openSync(state, DIRECTORY_FLAGS); }
  catch { throw changedHome(state); }
  try {
    const opened = fstatSync(fd, { bigint: true }), named = lstatSync(state, { bigint: true, throwIfNoEntry: false });
    if (!same(opened, expected) || !named || !same(named, opened)) throw changedHome(state);
    fchmodSync(fd, 0o700);
  } catch (error) { closeSync(fd); throw error; }
  return { fd, dev: expected.dev, ino: expected.ino, found };
}

/** A refusal raised after hardenHome: once it changed the mode it found, the refusal says so, and never that nothing was
 *  changed. The one place that text is decided. */
export function afterHardening(state: string, hardened: HardenedHome, error: unknown): unknown {
  if (hardened.found === undefined || hardened.found === 0o700 || !(error instanceof CommandFailure)) return error;
  if (error.message.includes("mode was set to 0700")) return error;
  return new CommandFailure(error.outcome, error.code, `${state} was read at mode ${four(hardened.found)} and its mode was set to 0700; ${error.message.replace(/;\s*nothing was changed\.?$/i, "")}`,
    { ...(error.remedy === undefined ? {} : { remedy: error.remedy }), ...(error.native === undefined ? {} : { native: error.native }) });
}

/** The check under the lock: an lstat of the path and the hardened descriptor must still name the folder hardened, and,
 *  where the decision used the home's entries, the descriptor's one listing must hold those names and the lock. */
export function heldHome(state: string, hardened: HardenedHome, held: HeldLock, decided: readonly string[] | undefined): HeldRead {
  const named = lstatSync(state, { bigint: true, throwIfNoEntry: false }), opened = fstatSync(hardened.fd, { bigint: true });
  if (!named || !same(named, opened) || !same(opened, hardened)) {
    if (hardened.found !== undefined && hardened.found !== 0o700)
      throw new CommandFailure("refused", "CONFLICT", `${state} changed after it was read: the folder read there was moved or replaced after its mode was set to 0700`);
    throw changedHome(state);
  }
  const entries = readdirSync(`/proc/self/fd/${hardened.fd}`).sort();
  if (decided !== undefined && JSON.stringify(entries) !== JSON.stringify([...new Set([...decided, LOCK])].sort()))
    throw afterHardening(state, hardened, changedHome(state));
  return { held, identity: { dev: hardened.dev, ino: hardened.ino }, entries };
}

/** The real Linux install from its decision read. It hardens only the folder it read, and only once it has decided to go
 *  ahead; the check under the lock compares again. `plan` plans a home read absent, and `apply` installs under the lock. */
export async function applyDecidedHome<T>(paths: DaemonPaths, daemonHome: string | undefined, early: UsableHome | undefined, plan: (decision: UsableHome) => void, apply: (held: HeldRead) => Promise<T>): Promise<T> {
  const { hardened, decided } = decideHome(paths, daemonHome, early, plan);
  try {
    const lock = acquireLock(join(paths.state, "service-repair.lock"));
    try { return await apply(heldHome(paths.state, hardened, lock, decided)); }
    finally { lock.release(); }
  } catch (error) { throw afterHardening(paths.state, hardened, error); }
  finally { closeSync(hardened.fd); }
}

/** Take the repair lock in the home this uninstall creates. Exclusive creation refuses a home that arrived after the absent read.
 *  A failure that leaves this folder behind keeps its own advice, or says what to inspect when it has none, and adds that another
 *  try may refuse the folder. */
export async function withCreatedUninstallHome<T>(state: string, unit: string, apply: (held: HeldRead) => Promise<T>): Promise<T> {
  const hardened = hardenHome(state, { kind: "absent" });
  if (!hardened) throw changedHome(state);
  try {
    try {
      const lock = await acquireLockAsync(join(state, LOCK));
      try { return await apply(heldHome(state, hardened, lock, undefined)); }
      finally { lock.release(); }
    } finally {
      // Remove only our empty directory. Never unlink the lifetime lock or someone else's entries.
      removeEmptyUninstallHome(state, hardened);
    }
  } catch (error) {
    if (!isCommandFailure(error) || !isCreatedUninstallHome(state, hardened)) throw error;
    const advice = error.remedy ?? `check the service with ${codeSpan(`systemctl --user status ${unit}`)}`;
    throw new CommandFailure(error.outcome, error.code, error.message, {
      ...error, cause: error.cause,
      remedy: `${advice.replace(/\.$/, "")}. Uninstall left ${state} in place and may refuse it on another try`,
    });
  } finally { closeSync(hardened.fd); }
}

function isCreatedUninstallHome(state: string, created: HomeIdentity): boolean {
  try {
    const named = lstatSync(state, { bigint: true, throwIfNoEntry: false });
    return named !== undefined && same(named, created);
  } catch { return false; }
}

function removeEmptyUninstallHome(state: string, created: HomeIdentity): void {
  try { if (isCreatedUninstallHome(state, created)) rmdirSync(state); }
  catch { /* The name or contents changed, or the filesystem refuses the cleanup. */ }
}

/** The real install's decision read, refused like the command's, compared with the command's read, and hardened once it
 *  decides to go ahead. A folder another process created first, between the read and the create, is read again. */
function decideHome(paths: DaemonPaths, daemonHome: string | undefined, early: UsableHome | undefined, plan: (decision: UsableHome) => void, again = false): { hardened: HardenedHome; decided: readonly string[] | undefined } {
  const decision = refuseHome(paths.state, snapshotHome(paths.state));
  if (early && !sameHome(early, decision))
    throw new CommandFailure("refused", "CONFLICT", `${paths.state} changed after it was read; resuming an unfinished service change may have written there, and its mode was left as it is`);
  // First-time Linux setup must confirm the service manager before creating daemon state.
  if (decision.kind === "absent") plan(decision);
  const decided = decideBeforeLock(paths, daemonHome, decision);
  const hardened = hardenHome(paths.state, decision);
  if (hardened) return { hardened, decided };
  if (again) throw changedHome(paths.state);
  return decideHome(paths, daemonHome, early, plan, true);
}

/** From the decision read alone, before the lock: undefined to go ahead without the home's entries, the entries when the
 *  decision used them, or the plan's own refusal, with nothing changed. The home's entries decide only for a surviving unit
 *  whose Node is retained in this home and missing from it; a lone lock a live process holds, or one the lock must judge
 *  itself, is busy, and goes ahead to wait at the lock. */
function decideBeforeLock(paths: DaemonPaths, daemonHome: string | undefined, decision: UsableHome): readonly string[] | undefined {
  if (decision.kind === "absent") return [];
  if (decision.entries.includes("service-unit.json") || decision.entries.includes("service-node")) return undefined;
  let node: string;
  try {
    const source = readLocalRecordSource(join(systemdUserUnitDirectory(), daemonUnitName(daemonHome)), 64 * 1024, true)?.toString("utf8");
    if (!source) return undefined;
    node = recordedSystemdArgv(source)[0]!;
  } catch { return undefined; }
  if (!isLinuxServiceNode(paths.state, node)) return undefined;
  if (classifyHome(paths.state, { dryRun: true, snapshot: decision }) === "state")
    throw new CommandFailure("refused", "CONFLICT", "the surviving daemon source does not match this installation's protected unit; nothing was changed");
  return decision.entries;
}

/** The one rule for a home whose retained Node is missing. In the install dry run it is lost when absent, empty, or holding only a
 *  lock inspectLock reads stale, and busy when that lone lock is held by a live process or is one the lock must judge
 *  itself. With a held read, the path must still name the listed folder, the listing must contain only the repair lock,
 *  and that lock must still have this run's nonce. Anything else is state. Uninstall supplies a held read only for a home it created. */
export function classifyHome(state: string, read: HomeRead): "lost" | "busy" | "state" {
  if ("held" in read) {
    const now = lstatSync(state, { bigint: true, throwIfNoEntry: false });
    if (!now || !same(now, read.identity) || read.entries.length !== 1 || read.entries[0] !== LOCK) return "state";
    try { const lock = inspectLock(join(state, LOCK)); return lock.state === "active" && lock.owner.nonce === read.held.nonce ? "lost" : "state"; }
    catch { return "state"; }
  }
  const snapshot = read.snapshot ?? snapshotHome(state);
  if (snapshot.kind === "absent") return "lost";
  if (snapshot.kind !== "dir") return "state";
  if (snapshot.entries.length === 0) return "lost";
  if (snapshot.entries.length !== 1 || snapshot.entries[0] !== LOCK) return "state";
  try { return inspectLock(join(state, LOCK)).state === "stale" ? "lost" : "busy"; }
  catch { return "busy"; }
}

/** Check for absence without following links. Refuse even a broken symbolic link; an uninspectable path never proves absence. */
export function recoveryHomeAbsent(state: string): boolean {
  let home;
  try { home = lstatSync(state, { throwIfNoEntry: false }); }
  catch { return false; }
  if (home?.isSymbolicLink()) refuseHome(state, { kind: "symlink" });
  return home === undefined;
}

/** Without a home read, an ENOENT from verification is tolerated only when the home itself is absent. A symbolic
 *  link there is refused. A missing copy is also tolerated when classifyHome counts the home lost, from the install dry run's
 *  read or a listing under the repair lock. Real uninstall supplies that listing only after creating an absent home itself.
 *  In the install dry run, a lost home whose only fault is a mode that still lets
 *  its owner list it, which checkDir refuses as DIR_WRONG_MODE after its symlink, type and owner checks, is tolerated too:
 *  the real install's hardening sets that mode to 0700 before its plan.
 *  An explicit --daemon-home at that mode is refused earlier, by the command's target() checkDir, so this reaches only the
 *  default home. A recorded default home previews hardening during its separate retained Node check. */
export function renderRecoveredLinuxUnit<T>(state: string, unitPath: string, render: (node?: string) => T, homeRead?: HomeRead): T {
  const recoveredSource = readLocalRecordSource(unitPath, 64 * 1024, true)?.toString("utf8");
  if (!recoveredSource) throw new Error("the surviving daemon source could not be read");
  const existingNode = recordedSystemdArgv(recoveredSource)[0]!;
  const retained = isLinuxServiceNode(state, existingNode) ? existingNode : undefined;
  const rendered = render(retained);
  if (retained) {
    try { verifyLinuxServiceNode(state, retained); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // A copy that is gone can only be made again from the Node that it was made of.
      if ((code === "ENOENT" || code === "DIR_WRONG_MODE") && retained !== linuxServiceNodePath(state)) throw new Error("the retained service runtime does not match this Node");
      const lost = () => homeRead !== undefined && classifyHome(state, homeRead) === "lost";
      if (code === "ENOENT" && (homeRead === undefined ? recoveryHomeAbsent(state) : lost())) return rendered;
      if (code === "DIR_WRONG_MODE" && homeRead !== undefined && "dryRun" in homeRead && lost()) return rendered;
      throw error;
    }
  }
  return rendered;
}

/** Check the stable service copy before startup performs any recovery or creates a worker. */
export function verifyStartingLinuxServiceNode(state: string, readRecorded: () => UnitReceipt, serveArgv: () => string[]): void {
  if (!isLinuxServiceNode(state, process.execPath)) return;
  const receipt = readRecorded();
  const argv = recordedSystemdArgv(readFileSync(receipt.unitPath, "utf8"));
  if (argv[0] !== process.execPath) throw new Error("the retained service Node does not match the recorded native source");
  if (!recordedSourceIdentity(receipt, "systemd-user", serveArgv()).same)
    throw new Error("the retained service Node was started for another installed CLI");
  verifyLinuxServiceNode(state, process.execPath);
  const running = statSync("/proc/self/exe", { bigint: true }), named = lstatSync(process.execPath, { bigint: true });
  if (running.dev !== named.dev || running.ino !== named.ino) throw new Error("the retained service Node changed after launch");
}

function repairLinuxServiceNode(state: string, recordedArgv?: readonly string[]): string | undefined {
  if (!recordedArgv) return linuxServiceNodePath(state);
  const recorded = recordedArgv[0];
  return recorded && isLinuxServiceNode(state, recorded) ? recorded : undefined;
}

export function repairServiceProgram(paths: DaemonPaths, serveArgv: (node?: string) => string[], recordedArgv?: readonly string[]): { argv: string[]; node?: string } {
  const linux = process.platform === "linux";
  const node = linux ? repairLinuxServiceNode(paths.state, recordedArgv) : undefined;
  const argv = serveArgv(node);
  const entry = argv[argv.indexOf("daemon") - 1]!;
  if (recordedArgv && JSON.stringify(recordedArgv) !== JSON.stringify(argv)) throw new Error("the repair must finish from its recorded Cotal installation");
  // A running process loaded from the deleted bundle is not a replacement installation.
  for (const file of [entry, ...(linux ? [] : [join(dirname(entry), "daemon-cwd.js")])]) {
    if (!statSync(file).isFile()) throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", "this Cotal installation cannot repair the missing daemon program; reinstall Cotal first");
  }
  if (node) {
    if (recordedArgv) verifyLinuxServiceNode(paths.state, node);
    else retainLinuxServiceNode(paths.state, node);
  }
  if (!statSync(argv[0]!).isFile()) throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", "this Cotal installation cannot repair the missing daemon program; reinstall Cotal first");
  if (linux) {
    accessSync(argv[0]!, constants.X_OK);
    accessSync(entry, constants.R_OK);
  }
  return { argv, node };
}
