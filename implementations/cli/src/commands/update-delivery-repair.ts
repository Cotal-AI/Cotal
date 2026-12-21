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
 * It acts only after reading a gone stack delivery member, a matching live plain-process pin and
 * this machine's stack registration for the same broker, then reading all three again under the
 * root's whole-stack lock. It can print `✓ repaired the delivery record of <space> (pid <pid>)`,
 * `! the delivery record of <space> was not repaired: <reason>. <delivery-state> To repair it
 * yourself, stop the delivery daemon and run \`cotal up\`.` after an attempt, or the same failure
 * line with `No delivery daemon was stopped.` when another whole-stack operation holds the lock.
 * Every other state is left as it was and prints nothing. The step never changes the update's
 * outcome or exit code.
 */
import { CommandFailure } from "@cotal-ai/core";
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
import { acquireStackOperationLock, isStackMember, readStackJournal, STACK_DEFINITION } from "../lib/stack-journal.js";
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

interface SplitReading {
  readonly member: { definition: ServiceDefinitionSnapshot; instance: ServiceInstanceSnapshot };
}

/** Read only the split state this step can repair. The plain process must have a matching creation
 *  pin. A reused PID is a `mismatch`, and a mismatched, torn or unreadable pin leaves the folder
 *  outside this repair. Any failed read has the same result. */
function readSplitRecords(root: string, space: string): SplitReading | undefined {
  const member = stackDeliveryMember(root, space, (state) => state === "gone");
  if (!member) return undefined;
  const context = { root, space };
  if (!processRecorded(DELIVERY_PROCESS, context)) return undefined;
  const plain = verifyIdentityPin(localProcessPath(DELIVERY_PROCESS.pidFile, context));
  const memberPid = member.instance.record.value.process?.pid;
  return plain.kind === "match" && plain.record.pid !== memberPid ? { member } : undefined;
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
 *  each other; an address that cannot be compared does not authorize a repair. */
function repairAuthorized(root: string, space: string): boolean {
  const journal = readStackJournal(root)?.journal;
  if (journal?.space !== space) return false;
  const registered = localMeshesForRoot(root).filter((entry) => entry.space === space);
  if (!registered.length) return false;
  const saved = brokerAddressKey(journal.server);
  return saved !== undefined && registered.some((entry) => {
    const current = brokerAddressKey(entry.server);
    return current !== undefined && current === saved;
  });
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

type RootOutcome =
  | { kind: "repaired"; pid?: number }
  | { kind: "not-repaired"; detail: string; running: boolean }
  | { kind: "held"; detail: string };

/** The line printed after this step acted or tried to take the whole-stack lock. */
function outcomeLine(folder: RepairFolder, outcome: RootOutcome): string {
  const head = `! the delivery record of ${folder.space}`;
  switch (outcome.kind) {
    case "repaired":
      return c.green(`✓ repaired the delivery record of ${folder.space}${outcome.pid === undefined ? "" : ` (pid ${outcome.pid})`}`);
    case "not-repaired":
      return `${head} was not repaired: ${outcome.detail}. ${outcome.running ? "The delivery daemon runs as a plain process." : "No delivery daemon runs."} To repair it yourself, ${MANUAL_REMEDY}.`;
    case "held":
      return `${head} was not repaired: ${outcome.detail}. No delivery daemon was stopped. To repair it yourself, ${MANUAL_REMEDY}.`;
  }
}

/** Read the repairable state and its authority together. A failed read is not a split reading. */
function readFolder(folder: RepairFolder): SplitReading | undefined {
  try {
    const seen = readSplitRecords(folder.root, folder.space);
    return seen && repairAuthorized(folder.root, folder.space) ? seen : undefined;
  } catch { return undefined; }
}

/** Repair one folder, and say what came of it.
 *
 *  The stop and the start run under the root's whole-stack lock, which is the lock every whole-stack
 *  operation holds for its whole run (stack-journal.ts:426-432). Without it a `cotal down` starting
 *  between the stop and the start plans this member as gone, then finds it running and ends partial,
 *  while this step reports a repair. A root another operation already holds is reported, not waited
 *  on and not repaired, but only after the first read positively found the repairable state.
 *
 *  The first read decides only whether this folder is worth locking; it is thrown away. What the
 *  stop and the start act on is the read taken under the lock, records and authority together,
 *  because both can change while the lock is being waited for and a registry write takes no lock of
 *  this root. A registration that is gone by then leaves the folder alone. */
async function repairOneFolder(folder: RepairFolder): Promise<RootOutcome | undefined> {
  const first = readFolder(folder);
  if (!first) return undefined;
  let lock: MaintenanceLock;
  try {
    lock = acquireStackOperationLock(folder.root, "update delivery repair");
  } catch (error) {
    return error instanceof CommandFailure && error.code === "LIFECYCLE_BLOCKED"
      ? { kind: "held", detail: detailOf(error) }
      : undefined;
  }
  try {
    const held = readFolder(folder);
    if (!held) return undefined;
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
    try { releaseMaintenanceLock(lock); } catch { /* The repair cannot change the update's result. */ }
  }
}

/** Whether a registered root goes on this update's list. */
function admitRegistryRoot(root: string, space: string): boolean {
  try { return repairAuthorized(root, space); }
  catch { return false; }
}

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
 *  Registry and folder read failures add nothing to the list and do not escape this step. */
function repairFolders(target: Record<string, unknown>, managers: readonly OwnUpdateManager[]): RepairFolder[] {
  const found = new Map<string, RepairFolder>();
  const add = (row: RepairFolder): void => {
    try {
      const key = `${row.root}\u0000${row.space}`;
      if (!found.has(key) && !skipUpdateStack(row.root, row.space)) found.set(key, row);
    } catch { /* A folder this step cannot read is not a split reading. */ }
  };
  for (const manager of managers) add({ root: manager.root, space: manager.space, server: manager.server });
  if (typeof target.on === "string" || typeof target.creds === "string") return [...found.values()];
  let registry: ReturnType<typeof readMeshRegistry>;
  try { registry = readMeshRegistry(); }
  catch { return [...found.values()]; }
  const asked = typeof target.server === "string" ? brokerAddressKey(target.server) : undefined;
  for (const entry of registry.entries) {
    if (typeof target.space === "string" && entry.space !== target.space) continue;
    // An address neither side can take apart is not a match. `brokerAddressKey` answers `undefined`
    // for one, and two of those compared directly would select a mesh the person did not ask for.
    if (typeof target.server === "string" && (asked === undefined || brokerAddressKey(entry.server) !== asked)) continue;
    if (!admitRegistryRoot(entry.root, entry.space)) continue;
    add({ root: entry.root, space: entry.space, server: entry.server });
  }
  return [...found.values()];
}

/** Repair every local root and space this update works over that an earlier release left split. */
export async function repairLocalSplitDelivery(target: Record<string, unknown>): Promise<{ userLines: string[] }> {
  try {
    const userLines: string[] = [];
    const selected = await selectUpdateManagers(target);
    for (const folder of repairFolders(target, selected.managers)) {
      // Nothing in this repair may escape into the update. A throw outside the action's own catch
      // leaves this folder as it was and says nothing.
      const outcome = await repairOneFolder(folder).catch(() => undefined);
      if (outcome) userLines.push(outcomeLine(folder, outcome));
    }
    return { userLines };
  } catch { return { userLines: [] }; }
}
