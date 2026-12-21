/**
 * Put a split folder's delivery record back on the process that serves it.
 *
 * A release before the controller fence stopped a controller-owned delivery daemon as a plain
 * local process and started a plain one in its place, so the stack's delivery instance record kept
 * naming the process the fence had stopped while the plain record named the daemon that serves.
 * The cut that made that state does not run again, and nothing else repairs it, so `cotal update`
 * carries this step for the local roots it already works over, whether or not a cut ran.
 *
 * It is a repair, not a refusal: an update's outcome and exit code do not change because of it. A
 * folder that is not split is left alone and prints nothing. Every other outcome is reported,
 * including a root this step could not census, could not lock, or could not put back, because
 * silence is what a person reads as a folder whose records agree.
 */
import {
  authDir,
  brokerAddressKey,
  DELIVERY_PROCESS,
  loadSpaceAuth,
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
import { selectOwnManagers, skipUpdateStack, type OwnUpdateManager } from "../lib/update-managers.js";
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

/** The split member of this folder: a stack delivery member whose process is observed gone, beside
 *  a plain delivery record whose own process the identity pin proves is the one it names. Undefined
 *  in every other state, a folder with no stack and a folder whose daemon simply stopped included.
 *
 *  Gone is the only state repaired, and it is the state the split was observed in. Every other
 *  state a member can read is left alone because this step repairs only what it can prove: a member
 *  reading `foreign-pid`, `unreadable`, `foreign-host`, `previous-boot`, `members-running` or
 *  `unresolved-launch` has a process this host cannot account for, and the plain record beside it
 *  can be that member's own daemon, which this step would then stop for nothing. */
function splitDeliveryMember(
  root: string,
  space: string,
): { definition: ServiceDefinitionSnapshot; instance: ServiceInstanceSnapshot } | undefined {
  const member = stackDeliveryMember(root, space, (state) => state === "gone");
  if (!member) return undefined;
  const context = { root, space };
  if (!processRecorded(DELIVERY_PROCESS, context)) return undefined;
  return verifyIdentityPin(localProcessPath(DELIVERY_PROCESS.pidFile, context)).kind === "match" ? member : undefined;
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

/** Repair one folder, or return undefined when it is not split.
 *
 *  The stop and the start run under the root's whole-stack lock, which is the lock every whole-stack
 *  operation holds for its whole run (stack-journal.ts:426-432). Without it a `cotal down` starting
 *  between the stop and the start plans this member as gone, then finds it running and ends partial,
 *  while this step reports a repair. A root another operation already holds is reported, not waited
 *  on and not repaired. The split is read again under the lock, because the operation that held the
 *  root first may have been the one that settled it. */
async function repairOneFolder(folder: RepairFolder): Promise<string | undefined> {
  if (!splitDeliveryMember(folder.root, folder.space)) return undefined;
  let lock: MaintenanceLock;
  try {
    lock = acquireStackOperationLock(folder.root, "update delivery repair");
  } catch (error) {
    return `! the delivery record of ${folder.space} was not repaired: ${detailOf(error)}. No delivery daemon was stopped. To repair it yourself, ${MANUAL_REMEDY}.`;
  }
  try {
    const member = splitDeliveryMember(folder.root, folder.space);
    if (!member) return undefined;
    // The plain record goes first: the delivery adapter refuses to build a launch while a live,
    // foreign or unresolved plain record stands beside the member it is starting. The stop is
    // inside this try because two of its throws follow a delivered signal, so neither leaves the
    // daemon provably up: `stopLocalProcess` throws at local-process-stop.ts:260 when a signalled
    // process does not confirm its exit, and again from its own `finally` at :273 when the record
    // of a process that did exit could not be removed. Every other throw of that function happens
    // before the signal, and the restore below adopts a daemon those leave running.
    await stopLocalProcess(DELIVERY_PROCESS, { root: folder.root, space: folder.space });
    const started = await startProcessService(member.definition, { instance: member.instance.name });
    const pid = started.instance.record.value.process?.pid;
    return c.green(`✓ repaired the delivery record of ${folder.space}${pid === undefined ? "" : ` (pid ${pid})`}`);
  } catch (error) {
    const restored = await restorePlainDaemon(folder);
    return `! the delivery record of ${folder.space} was not repaired: ${detailOf(error)}. ${restored ? "The delivery daemon runs as a plain process." : "No delivery daemon runs."} To repair it yourself, ${MANUAL_REMEDY}.`;
  } finally {
    try { releaseMaintenanceLock(lock); }
    catch { console.error(`! the whole-stack lock of ${folder.root} was not released, so \`cotal up\` and \`cotal down\` refuse this root until it is.`); }
  }
}

/** Every local folder this update works over, as root, space and broker address: the Managers the
 *  selector returned, plus the registered local meshes the same space and broker filters admit.
 *
 *  A split folder outlives the Manager that was running when the fence made it, so a root is read
 *  from the registry too rather than only through a live Manager; a folder whose Manager has since
 *  exited is repaired instead of passed over in silence. `--on` names one Manager, so it selects
 *  only what the census returned, and a registry this step cannot read adds nothing. */
function repairFolders(
  target: Record<string, unknown>,
  managers: readonly OwnUpdateManager[],
): { folders: RepairFolder[]; unread?: string } {
  const found = new Map<string, RepairFolder>();
  const add = (row: RepairFolder): void => {
    const key = `${row.root}\u0000${row.space}`;
    if (!found.has(key) && !skipUpdateStack(row.root, row.space)) found.set(key, row);
  };
  for (const manager of managers) add({ root: manager.root, space: manager.space, server: manager.server });
  if (typeof target.on === "string" || typeof target.creds === "string") return { folders: [...found.values()] };
  let entries: readonly { root: string; space: string; server: string }[];
  try { entries = readMeshRegistry().entries; }
  catch (error) { return { folders: [...found.values()], unread: detailOf(error) }; }
  for (const entry of entries) {
    if (typeof target.space === "string" && entry.space !== target.space) continue;
    if (typeof target.server === "string" && brokerAddressKey(entry.server) !== brokerAddressKey(target.server)) continue;
    add({ root: entry.root, space: entry.space, server: entry.server });
  }
  return { folders: [...found.values()] };
}

/** Repair every local root and space this update works over that an earlier release left split. */
export async function repairLocalSplitDelivery(target: Record<string, unknown>): Promise<{ userLines: string[] }> {
  const userLines: string[] = [];
  const selected = await selectOwnManagers(target);
  // Silence belongs to a folder whose records agree. A census this step could not complete knows of
  // no folder at all, so it says that instead, and the update's outcome is still not this step's.
  if (selected.census === "unreadable") {
    userLines.push(`! the delivery records of this machine's local stacks were not checked: ${selected.reason ?? "the local Manager census could not be read"}. A folder an earlier release left split is still split. To repair one yourself, ${MANUAL_REMEDY}.`);
    return { userLines };
  }
  const scan = repairFolders(target, selected.managers);
  if (scan.unread !== undefined) {
    userLines.push(`! the mesh registry was not read, so only the local roots with a running Manager were checked: ${scan.unread}. To repair a folder yourself, ${MANUAL_REMEDY}.`);
  }
  for (const folder of scan.folders) {
    try {
      const line = await repairOneFolder(folder);
      if (line) userLines.push(line);
    } catch (error) {
      // A record this step could not read. The stop and the start both sit under the lock inside
      // `repairOneFolder`, whose own catch answers for them, so nothing was stopped, the folder is
      // as it was, and the person is given the repair by hand.
      userLines.push(`! the delivery record of ${folder.space} was not repaired: ${detailOf(error)}. To repair it yourself, ${MANUAL_REMEDY}.`);
    }
  }
  return { userLines };
}
