/**
 * Put a split folder's delivery record back on the process that serves it.
 *
 * A release before the controller fence stopped a controller-owned delivery daemon as a plain
 * local process and started a plain one in its place, so the stack's delivery instance record kept
 * naming the process the fence had stopped while the plain record named the daemon that serves.
 * The cut that made that state does not run again, and nothing else repairs it, so the reconcile
 * pass of `cotal update` carries this step over the local roots it already works over.
 *
 * WHERE IT RUNS is decided at its one call site in update.ts, in a comment beside the call: the
 * reconcile pass, not the `--self` returns that find nothing newer, and not Windows. Nothing in
 * this file widens that, and the docs and the changeset say the same reach.
 *
 * It is a repair, not a refusal: an update's outcome and exit code do not change because of it. A
 * folder that is not split is left alone and prints nothing. Every other outcome is reported,
 * including a root this step could not census, could not lock, or could not put back, because
 * silence from a run that reached this step is what a person reads as a folder whose records agree.
 */
import {
  authDir,
  brokerAddressKey,
  DELIVERY_PROCESS,
  loadSpaceAuth,
  localMeshesForRoot,
  localProcessPath,
  readMeshRegistry,
  releaseMaintenanceLock,
  verifyIdentityPin,
  type MaintenanceLock,
} from "@cotal-ai/workspace";
import { ensureDelivery } from "../lib/delivery-proc.js";
import { processRecorded, stopLocalProcess } from "../lib/local-process-stop.js";
import { serviceDefinitionStore, type ServiceDefinitionSnapshot } from "../lib/service-definitions.js";
import { observeServiceProcess, serviceInstances, type ServiceInstanceSnapshot, type ServiceProcessState } from "../lib/service-instances.js";
import { startProcessService } from "../lib/service-process.js";
import { acquireStackOperationLock, isStackMember, readStackJournal, stackRoleApplies, STACK_DEFINITION } from "../lib/stack-journal.js";
import { skipUpdateStack, type OwnUpdateManager } from "../lib/update-managers.js";
import { selectUpdateManagers } from "./update-target.js";
import { c } from "../ui.js";

/** The remedy a person can run when this step could not put the record back. */
const MANUAL_REMEDY = "stop the delivery daemon and run `cotal up`";

/** The stack's delivery member, when the journal names one for this space, its instance record is
 *  readable, its observed process is one `wants` accepts, and its definition is readable and is
 *  this stack's delivery adapter launching at this root.
 *
 *  The root comparison comes FIRST, so a definition launching at another folder is rejected here
 *  without that folder being read at all: `isStackMember` reads the journal at the launch's own
 *  root, and another root's journal is one this folder has no business failing on. Once the roots
 *  match, `isStackMember` reads this folder's journal, the same one read above, and requires an
 *  adapter launch of the role's own adapter that the journal names.
 *
 *  This builds no refusal of its own. It does read records, and a read that cannot be decoded
 *  throws. `wants` is applied where the cut's own process check was, so a member whose process
 *  state the caller does not want is answered before any definition record is read. */
export function stackDeliveryMember(
  root: string,
  space: string,
  wants: (state: ServiceProcessState) => boolean,
): { definition: ServiceDefinitionSnapshot; instance: ServiceInstanceSnapshot } | undefined {
  const journal = readStackJournal(root)?.journal;
  const instanceId = journal?.space === space ? journal.members.find((row) => row.role === "delivery")?.instanceId : undefined;
  if (!instanceId) return undefined;
  const instance = serviceInstances(space, STACK_DEFINITION.delivery).find((row) => row.name === instanceId);
  if (!instance || !wants(observeServiceProcess(instance.record.value))) return undefined;
  const definition = serviceDefinitionStore(space).read(instance.record.value.definition);
  if (!definition) return undefined;
  const launch = definition.record.value.launch;
  if (launch.type !== "adapter" || launch.options.root !== root) return undefined;
  if (!isStackMember(space, definition.name)) return undefined;
  return { definition, instance };
}

/** What the plain delivery record of a folder names. `none` is a positive reading: either no
 *  record stands there, or its pin proves the process it names has exited. */
type PlainRecord = { kind: "none" } | { kind: "live"; pid: number } | { kind: "unattributable"; pid?: number };

/** Read the plain delivery record. A pin that is neither a match nor a proven exit leaves a record
 *  this host cannot attribute, which is a reading of its own and never passes for nothing running. */
function plainDeliveryRecord(root: string, space: string): PlainRecord {
  const context = { root, space };
  if (!processRecorded(DELIVERY_PROCESS, context)) return { kind: "none" };
  const pin = verifyIdentityPin(localProcessPath(DELIVERY_PROCESS.pidFile, context));
  if (pin.kind === "gone") return { kind: "none" };
  if (pin.kind === "match") return { kind: "live", pid: pin.record.pid };
  return pin.kind === "mismatch" ? { kind: "unattributable", pid: pin.record.pid } : { kind: "unattributable" };
}

const describePlain = (plain: PlainRecord): string =>
  plain.kind === "none" ? "names no running process"
    : plain.kind === "live" ? `names live pid ${plain.pid}`
      : plain.pid === undefined ? "names a process this host cannot attribute" : `names pid ${plain.pid}, which this host cannot attribute`;

/** What one folder's records say. Every value but `split` is also a {@link RootOutcome} kind, and
 *  `split` is the only one a stop follows. */
type FolderReading =
  | { kind: "agree" }
  | { kind: "split"; member: { definition: ServiceDefinitionSnapshot; instance: ServiceInstanceSnapshot } }
  | { kind: "conflict"; detail: string }
  | { kind: "unprovable"; member: string; plain: string }
  | { kind: "unreadable"; detail: string };

/**
 * Read the stack's delivery member against the plain delivery record beside it.
 *
 * `agree` needs both records read and either naming the same process or both positively naming
 * nothing running. It is the one reading that prints nothing, so nothing a read did not establish
 * may reach it. Two journals say positively that this folder has no stack delivery member: one
 * that names no delivery row, and an open stack, which has no delivery member by its mode
 * (stack-journal.ts:69-71 and :52-54) and whose row the journal requires to be empty. Neither is a
 * second record, so neither can disagree with the plain one.
 *
 * `split` is the one reading this step repairs, and it is the state the defect was observed in:
 * the member's process is gone and the plain record's own process is the one its identity pin
 * names. Everything else is `unprovable`: a member reading `foreign-pid`, `unreadable`,
 * `foreign-host`, `previous-boot`, `members-running` or `unresolved-launch` has a process this
 * host cannot account for, and a plain record this host cannot attribute can front that member's
 * own daemon.
 *
 * A row this host cannot resolve is read by what the row itself says. A row naming an instance
 * whose record is not there establishes nothing about what serves, so it is `unprovable` whatever
 * the plain record says. A row naming no instance records a member that was never launched, which
 * is a reading of its own: it agrees with a plain record that names nothing running, and it is
 * `unprovable` beside one that names a live process, which is the shape where a daemon serves a
 * folder whose stack never started one. None of these justifies a stop, and all but agreement are
 * reported.
 */
function readFolderRecords(root: string, space: string): FolderReading {
  const journal = readStackJournal(root)?.journal;
  // No controller stack claims delivery in this folder, so there is no second record to disagree
  // with and a plain daemon here is simply a plain daemon. An open stack has no delivery member at
  // all (stack-journal.ts:69-71), and its journal row is required to be empty, so the journal says
  // positively that there is nothing here to disagree with.
  if (journal?.space !== space) return { kind: "agree" };
  const deliveryRow = journal.members.find((row) => row.role === "delivery");
  if (!deliveryRow || !stackRoleApplies(journal.mode, "delivery")) return { kind: "agree" };
  const plain = plainDeliveryRecord(root, space);
  const member = stackDeliveryMember(root, space, () => true);
  if (!member) {
    // A row naming an instance this host cannot resolve establishes nothing about what serves,
    // whatever the plain record says, so it is reported. A row naming no instance records a member
    // that was never launched, which is a reading: it agrees with a plain record that names nothing
    // running, and disagrees with one that names a live process.
    if (deliveryRow.instanceId !== null) return { kind: "unprovable", member: `names ${deliveryRow.instanceId}, an instance record this host cannot resolve`, plain: describePlain(plain) };
    return plain.kind === "none" ? { kind: "agree" } : { kind: "unprovable", member: "names no launched instance", plain: describePlain(plain) };
  }
  const state = observeServiceProcess(member.instance.record.value);
  const memberPid = member.instance.record.value.process?.pid;
  const described = `reads ${state}${memberPid === undefined ? "" : ` (pid ${memberPid})`}`;
  if (plain.kind === "none") return state === "gone" ? { kind: "agree" } : { kind: "unprovable", member: described, plain: describePlain(plain) };
  if (plain.kind === "live" && plain.pid === memberPid) return { kind: "agree" };
  if (plain.kind === "live" && state === "gone") return { kind: "split", member };
  return { kind: "unprovable", member: described, plain: describePlain(plain) };
}

/** Whether this update may stop and start the delivery member of `root` for `space`.
 *
 *  Positive authority only. The root's own stack journal has to be readable and name this space,
 *  this machine's registration for that root and space has to be one the stack itself made, and
 *  that registration's broker has to be the journal's saved one. `localMeshesForRoot` is the
 *  registry's own answer to which entries a root runs, the same one a local teardown acts on, and
 *  it excludes a hand-registered or discovered record. Such a record can name a broker on another
 *  machine while sharing a root with an older controller stack, and it is no authority to stop
 *  that stack's daemon.
 *
 *  Both broker keys have to exist. `brokerAddressKey` answers `undefined` for an address it cannot
 *  take apart, so comparing the two keys directly let two different unparseable addresses prove
 *  each other; an address that cannot be compared is a conflict and says so. */
function repairAuthority(root: string, space: string): { kind: "authorized" } | { kind: "conflict"; detail: string } {
  const conflict = (detail: string): { kind: "conflict"; detail: string } => ({ kind: "conflict", detail });
  const journal = readStackJournal(root)?.journal;
  if (journal?.space !== space) return conflict(`${root} has no readable stack journal for ${space}`);
  const registered = localMeshesForRoot(root).filter((entry) => entry.space === space);
  if (!registered.length) {
    return conflict(`${root} holds a controller stack for ${space}, and this machine has no stack registration for it; a hand-registered or discovered record is not one`);
  }
  const saved = brokerAddressKey(journal.server);
  if (saved === undefined) {
    return conflict(`${root} saved the broker ${journal.server} for ${space} in its stack journal, and that is not an address this can compare with a registration`);
  }
  if (!registered.some((entry) => brokerAddressKey(entry.server) === saved)) {
    return conflict(`${root} is registered for ${space} at ${registered.map((entry) => entry.server).join(", ")} and its stack journal saved ${journal.server}`);
  }
  return { kind: "authorized" };
}

/** One local folder this step works over. The repair needs the root, its space and its broker
 *  address, which a selected Manager and a registered mesh both carry. */
interface RepairFolder {
  readonly root: string;
  readonly space: string;
  readonly server: string;
}

/** Start the plain daemon after a repair that could not put the record back, with the call the
 *  fence that made this state used for its own restore. Delivery is not left down because the
 *  repair tried. It reports what is there rather than what the repair meant to do: a daemon the
 *  failed stop left running is adopted and reported running, because `ensureDelivery` reuses a
 *  record it reads alive instead of starting a second daemon on the same fanout. */
async function restorePlainDaemon(folder: RepairFolder): Promise<boolean> {
  const previous = process.cwd();
  try {
    // `ensureDelivery` resolves its root from the working directory, so the folder this step is
    // repairing is the one it starts a daemon in.
    if (previous !== folder.root) process.chdir(folder.root);
    const open = !loadSpaceAuth(authDir(folder.root), folder.space);
    return (await ensureDelivery({ space: folder.space, server: folder.server, open })).running;
  } catch {
    return false;
  } finally {
    if (process.cwd() !== previous) process.chdir(previous);
  }
}

const detailOf = (error: unknown): string => error instanceof Error ? error.message : String(error);

/**
 * The closed list of what this step can conclude about one local root. Every root it looks at ends
 * on one of these, and every one but `agree` prints a line, so silence from this step means this
 * folder's two delivery records agree and nothing else. A new reason to stay silent cannot be added
 * without adding a member here.
 */
type RootOutcome =
  | { kind: "agree" }
  | { kind: "repaired"; pid?: number }
  | { kind: "not-repaired"; detail: string; running: boolean }
  | { kind: "held"; detail: string }
  | { kind: "conflict"; detail: string }
  | { kind: "unprovable"; member: string; plain: string }
  | { kind: "unreadable"; detail: string };

/** The one line an outcome prints, or undefined for the one outcome that prints nothing. */
function outcomeLine(folder: RepairFolder, outcome: RootOutcome): string | undefined {
  const head = `! the delivery record of ${folder.space}`;
  switch (outcome.kind) {
    case "agree":
      return undefined;
    case "repaired":
      return c.green(`✓ repaired the delivery record of ${folder.space}${outcome.pid === undefined ? "" : ` (pid ${outcome.pid})`}`);
    case "not-repaired":
      return `${head} was not repaired: ${outcome.detail}. ${outcome.running ? "The delivery daemon runs as a plain process." : "No delivery daemon runs."} To repair it yourself, ${MANUAL_REMEDY}.`;
    case "held":
      return `${head} was not repaired: ${outcome.detail}. No delivery daemon was stopped. To repair it yourself, ${MANUAL_REMEDY}.`;
    case "conflict":
      return `${head} was not repaired: ${outcome.detail}. No delivery daemon was stopped, because this update has no registration that authorizes it to stop one in that folder.`;
    case "unprovable":
      return `${head} disagrees with the delivery daemon recorded beside it and was not repaired: the stack's delivery member ${outcome.member} and the plain record ${outcome.plain}. Nothing was stopped, because neither record proves which process serves. To repair it yourself, ${MANUAL_REMEDY}.`;
    case "unreadable":
      return `${head} was not read: ${outcome.detail}. To repair it yourself, ${MANUAL_REMEDY}.`;
  }
}

/** The one decision this step makes about a folder, from the folder's own records.
 *
 *  Every read it needs happens here, and it answers rather than throws, so a folder that cannot be
 *  read becomes a reported outcome instead of the update's problem. The first look and the look
 *  under the lock call this same function, so the two cannot diverge and a caller cannot act on
 *  half a decision.
 *
 *  The records come first and authority second: a folder whose records agree is silent whether or
 *  not this update would have been allowed to touch it, and a folder nothing authorizes is a
 *  `conflict` only once there is something there to act on. */
function readFolder(folder: RepairFolder): FolderReading {
  try {
    const seen = readFolderRecords(folder.root, folder.space);
    if (seen.kind === "agree") return seen;
    const authority = repairAuthority(folder.root, folder.space);
    return authority.kind === "authorized" ? seen : { kind: "conflict", detail: authority.detail };
  } catch (error) {
    return { kind: "unreadable", detail: detailOf(error) };
  }
}

/** Repair one folder, and say what came of it.
 *
 *  The stop and the start run under the root's whole-stack lock, which is the lock every whole-stack
 *  operation holds for its whole run (stack-journal.ts:426-432). Without it a `cotal down` starting
 *  between the stop and the start plans this member as gone, then finds it running and ends partial,
 *  while this step reports a repair. A root another operation already holds is reported, not waited
 *  on and not repaired.
 *
 *  The first read decides only whether this folder is worth locking; it is thrown away. What the
 *  stop and the start act on is the read taken under the lock, records and authority together,
 *  because both can change while the lock is being waited for and a registry write takes no lock of
 *  this root. A registration that is gone by then reads as a `conflict` and nothing is stopped. */
async function repairOneFolder(folder: RepairFolder): Promise<RootOutcome> {
  const first = readFolder(folder);
  if (first.kind !== "split") return first;
  let lock: MaintenanceLock;
  try {
    lock = acquireStackOperationLock(folder.root, "update delivery repair");
  } catch (error) {
    return { kind: "held", detail: detailOf(error) };
  }
  try {
    const held = readFolder(folder);
    if (held.kind !== "split") return held;
    // The plain record goes first: the delivery adapter refuses to build a launch while a live,
    // foreign or unresolved plain record stands beside the member it is starting. The stop is
    // inside this try because two of its throws follow a delivered signal, so neither leaves the
    // daemon provably up: `stopLocalProcess` throws at local-process-stop.ts:260 when a signalled
    // process does not confirm its exit, and again from its own `finally` at :273 when the record
    // of a process that did exit could not be removed. Every other throw of that function happens
    // before the signal, and the restore below adopts a daemon those leave running.
    await stopLocalProcess(DELIVERY_PROCESS, { root: folder.root, space: folder.space });
    const started = await startProcessService(held.member.definition, { instance: held.member.instance.name });
    const pid = started.instance.record.value.process?.pid;
    return pid === undefined ? { kind: "repaired" } : { kind: "repaired", pid };
  } catch (error) {
    return { kind: "not-repaired", detail: detailOf(error), running: await restorePlainDaemon(folder) };
  } finally {
    try { releaseMaintenanceLock(lock); }
    catch { console.error(`! the whole-stack lock of ${folder.root} was not released, so \`cotal up\` and \`cotal down\` refuse this root until it is.`); }
  }
}

/** Whether a registered root goes on this update's list.
 *
 *  A root whose authority cannot be read is kept: the folder, not the list, owns that failure, and
 *  `repairOneFolder` reports it as `unreadable` rather than the update failing on a folder it was
 *  only passing by. A root that reads cleanly and is not authorized is left off, so a
 *  hand-registered or discovered record never puts one on the list. */
function admitRegistryRoot(root: string, space: string): boolean {
  try { return repairAuthority(root, space).kind === "authorized"; }
  catch { return true; }
}

/** Whether the scan that built the folder list saw everything it was supposed to. `incomplete`
 *  carries why, and a scan that is incomplete says so even when every folder it did reach agrees. */
type Scan = { folders: RepairFolder[]; incomplete?: string };

/** Every local folder this update works over, as root, space and broker address: the Managers the
 *  selector returned, plus the registered roots that `admitRegistryRoot` admits.
 *
 *  A split folder outlives the Manager that was running when the fence made it, so a root is read
 *  from the registry too rather than only through a live Manager; a folder whose Manager has since
 *  exited is repaired instead of passed over in silence. A registry entry is added only where the
 *  same authority check that governs the repair already says yes, so a hand-registered or
 *  discovered record never puts a root on this list. `--on` names one Manager and `--creds` names
 *  one off-registry mesh, so neither takes the registry route.
 *
 *  A registry record this step cannot read makes the scan incomplete. `readMeshRegistry` throws
 *  only when the directory itself cannot be listed and reports a damaged or unreadable record in
 *  `unusable`, so a root that vanished between the Manager census and this read would otherwise be
 *  dropped without a word.
 *
 *  Building this list reads other folders' records, and a damaged one throws. That throw belongs to
 *  the folder it came from, not to the list, so a root whose authority cannot be read is kept and
 *  reported by `repairOneFolder` as `unreadable`. The list builder never decides a folder's
 *  outcome; it only decides whether the folder is this update's to look at. */
function repairFolders(target: Record<string, unknown>, managers: readonly OwnUpdateManager[]): Scan {
  const found = new Map<string, RepairFolder>();
  const add = (row: RepairFolder): void => {
    const key = `${row.root}\u0000${row.space}`;
    if (!found.has(key) && !skipUpdateStack(row.root, row.space)) found.set(key, row);
  };
  for (const manager of managers) add({ root: manager.root, space: manager.space, server: manager.server });
  const folders = (): RepairFolder[] => [...found.values()];
  if (typeof target.on === "string" || typeof target.creds === "string") return { folders: folders() };
  let registry: ReturnType<typeof readMeshRegistry>;
  try { registry = readMeshRegistry(); }
  catch (error) { return { folders: folders(), incomplete: detailOf(error) }; }
  const asked = typeof target.server === "string" ? brokerAddressKey(target.server) : undefined;
  for (const entry of registry.entries) {
    if (typeof target.space === "string" && entry.space !== target.space) continue;
    // An address neither side can take apart is not a match. `brokerAddressKey` answers `undefined`
    // for one, and two of those compared directly would select a mesh the person did not ask for.
    if (typeof target.server === "string" && (asked === undefined || brokerAddressKey(entry.server) !== asked)) continue;
    if (!admitRegistryRoot(entry.root, entry.space)) continue;
    add({ root: entry.root, space: entry.space, server: entry.server });
  }
  if (!registry.unusable.length) return { folders: folders() };
  const first = registry.unusable[0];
  return { folders: folders(), incomplete: `${registry.unusable.length} mesh registration${registry.unusable.length === 1 ? "" : "s"} could not be read, the first being ${first === undefined ? "unnamed" : detailOf(first)}` };
}

/** Repair every local root and space this update works over that an earlier release left split. */
export async function repairLocalSplitDelivery(target: Record<string, unknown>): Promise<{ userLines: string[] }> {
  const userLines: string[] = [];
  const selected = await selectUpdateManagers(target);
  // Silence belongs to a folder whose records agree. A census this step could not complete knows of
  // no folder at all, so it says that instead, and the update's outcome is still not this step's.
  if (selected.census === "unreadable") {
    userLines.push(`! the delivery records of this machine's local stacks were not checked: ${selected.reason ?? "the local Manager census could not be read"}. A folder an earlier release left split is still split. To repair one yourself, ${MANUAL_REMEDY}.`);
    return { userLines };
  }
  const scan = repairFolders(target, selected.managers);
  if (scan.incomplete !== undefined) {
    userLines.push(`! not every local stack was checked for a split delivery record: ${scan.incomplete}. To repair a folder yourself, ${MANUAL_REMEDY}.`);
  }
  for (const folder of scan.folders) {
    // A record this step could not read is its own outcome. The stop and the start both sit under
    // the lock inside `repairOneFolder`, whose own catch answers for them, so a throw that reaches
    // here stopped nothing and the folder is as it was.
    const outcome: RootOutcome = await repairOneFolder(folder).catch((error: unknown) => ({ kind: "unreadable", detail: detailOf(error) } as const));
    const line = outcomeLine(folder, outcome);
    if (line !== undefined) userLines.push(line);
  }
  return { userLines };
}
