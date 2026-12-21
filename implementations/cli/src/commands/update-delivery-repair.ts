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
 * folder that is not split is left alone and prints nothing.
 */
import {
  authDir,
  DELIVERY_PROCESS,
  loadSpaceAuth,
  localProcessPath,
  verifyIdentityPin,
} from "@cotal-ai/workspace";
import { ensureDelivery } from "../lib/delivery-proc.js";
import { processRecorded, stopLocalProcess } from "../lib/local-process-stop.js";
import { serviceDefinitionStore, type ServiceDefinitionSnapshot } from "../lib/service-definitions.js";
import { observeServiceProcess, serviceInstances, type ServiceInstanceSnapshot, type ServiceProcessState } from "../lib/service-instances.js";
import { startProcessService } from "../lib/service-process.js";
import { isStackMember, readStackJournal, STACK_DEFINITION } from "../lib/stack-journal.js";
import { selectOwnManagers, type OwnUpdateManager } from "../lib/update-managers.js";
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

/** Start the plain daemon after a repair that could not put the record back, with the call the
 *  fence that made this state used for its own restore. Delivery is not left down because the
 *  repair tried. It reports what is there rather than what the repair meant to do: a daemon the
 *  failed stop left running is adopted and reported running, because `ensureDelivery` reuses a
 *  record it reads alive instead of starting a second daemon on the same fanout. */
async function restorePlainDaemon(manager: OwnUpdateManager): Promise<boolean> {
  const previous = process.cwd();
  try {
    // `ensureDelivery` resolves its root from the working directory, so the folder this step is
    // repairing is the one it starts a daemon in.
    if (previous !== manager.root) process.chdir(manager.root);
    const open = !loadSpaceAuth(authDir(manager.root), manager.space);
    return (await ensureDelivery({ space: manager.space, server: manager.server, open })).running;
  } catch {
    return false;
  } finally {
    if (process.cwd() !== previous) process.chdir(previous);
  }
}

/** Repair one folder, or return undefined when it is not split. */
async function repairOneFolder(manager: OwnUpdateManager): Promise<string | undefined> {
  const member = splitDeliveryMember(manager.root, manager.space);
  if (!member) return undefined;
  try {
    // The plain record goes first: the delivery adapter refuses to build a launch while a live,
    // foreign or unresolved plain record stands beside the member it is starting. The stop is
    // inside this try because two of its throws follow a delivered signal, so neither leaves the
    // daemon provably up: `stopLocalProcess` throws at local-process-stop.ts:260 when a signalled
    // process does not confirm its exit, and again from its own `finally` at :273 when the record
    // of a process that did exit could not be removed. Every other throw of that function happens
    // before the signal, and the restore below adopts a daemon those leave running.
    await stopLocalProcess(DELIVERY_PROCESS, { root: manager.root, space: manager.space });
    const started = await startProcessService(member.definition, { instance: member.instance.name });
    const pid = started.instance.record.value.process?.pid;
    return c.green(`✓ repaired the delivery record of ${manager.space}${pid === undefined ? "" : ` (pid ${pid})`}`);
  } catch (error) {
    const restored = await restorePlainDaemon(manager);
    const detail = error instanceof Error ? error.message : String(error);
    return `! the delivery record of ${manager.space} was not repaired: ${detail}. ${restored ? "The delivery daemon runs as a plain process." : "No delivery daemon runs."} To repair it yourself, ${MANUAL_REMEDY}.`;
  }
}

/** Repair every local root and space this update works over that an earlier release left split. */
export async function repairLocalSplitDelivery(target: Record<string, unknown>): Promise<{ userLines: string[] }> {
  const userLines: string[] = [];
  for (const manager of selectOwnManagers(target)) {
    try {
      const line = await repairOneFolder(manager);
      if (line) userLines.push(line);
    } catch (error) {
      // A record this step could not read. The stop and the start both sit inside the try of
      // `repairOneFolder`, which reaches here only from `splitDeliveryMember`, so nothing was
      // stopped, the folder is as it was, and the person is given the repair by hand.
      const detail = error instanceof Error ? error.message : String(error);
      userLines.push(`! the delivery record of ${manager.space} was not repaired: ${detail}. To repair it yourself, ${MANUAL_REMEDY}.`);
    }
  }
  return { userLines };
}
