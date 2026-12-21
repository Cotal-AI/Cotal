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

/** What this folder's two delivery records say about each other. `agree` is the only one that
 *  prints nothing, so every other reading reaches the person. */
type Disagreement =
  | { kind: "agree" }
  | { kind: "split"; member: { definition: ServiceDefinitionSnapshot; instance: ServiceInstanceSnapshot } }
  | { kind: "unprovable"; state: ServiceProcessState; memberPid?: number; plainPid: number };

/**
 * Read the stack's delivery member against the plain delivery record beside it.
 *
 * `split` is the one state this step repairs, and it is the state the defect was observed in: the
 * member's process is gone and the plain record's own process is the one its identity pin names.
 * `unprovable` is a real disagreement in a state no stop can be justified from. A member reading
 * `foreign-pid`, `unreadable`, `foreign-host`, `previous-boot`, `members-running` or
 * `unresolved-launch` has a process this host cannot account for, and a plain record this host
 * cannot attribute can front that member's own daemon, so stopping it would end delivery for
 * nothing. Those are reported and left alone rather than passed over, because a person reads
 * silence from this step as records that agree.
 *
 * Both records saying nothing runs is agreement: a pidfile whose pin reads `gone` names a dead
 * process, and so does a member that is gone.
 */
function deliveryDisagreement(root: string, space: string): Disagreement {
  const member = stackDeliveryMember(root, space, () => true);
  if (!member) return { kind: "agree" };
  const context = { root, space };
  if (!processRecorded(DELIVERY_PROCESS, context)) return { kind: "agree" };
  const pin = verifyIdentityPin(localProcessPath(DELIVERY_PROCESS.pidFile, context));
  if (pin.kind === "gone") return { kind: "agree" };
  const memberPid = member.instance.record.value.process?.pid;
  if (pin.kind === "match" && pin.record.pid === memberPid) return { kind: "agree" };
  const state = observeServiceProcess(member.instance.record.value);
  if (pin.kind === "match" && state === "gone") return { kind: "split", member };
  const plainPid = pin.kind === "match" || pin.kind === "mismatch" ? pin.record.pid : -1;
  return { kind: "unprovable", state, ...(memberPid === undefined ? {} : { memberPid }), plainPid };
}

/** Whether this update may stop and start the delivery member of `root` for `space`.
 *
 *  Positive authority only. The root's own stack journal has to name a delivery member for this
 *  space, and this machine's registration for that root and space has to be one the stack itself
 *  made, with a broker that agrees with the journal's saved one. `localMeshesForRoot` is the
 *  registry's own answer to which entries a root runs, the same one a local teardown acts on, and
 *  it excludes a hand-registered or discovered record. Such a record can name a broker on another
 *  machine while sharing a root with an older controller stack, and it is no authority to stop
 *  that stack's daemon. */
function repairAuthority(root: string, space: string): { kind: "none" | "authorized" } | { kind: "conflict"; detail: string } {
  const journal = readStackJournal(root)?.journal;
  if (journal?.space !== space || !journal.members.some((row) => row.role === "delivery")) return { kind: "none" };
  const registered = localMeshesForRoot(root).filter((entry) => entry.space === space);
  if (!registered.length) {
    return { kind: "conflict", detail: `${root} holds a controller stack for ${space}, and this machine has no stack registration for it; a hand-registered or discovered record is not one` };
  }
  if (!registered.some((entry) => brokerAddressKey(entry.server) === brokerAddressKey(journal.server))) {
    return { kind: "conflict", detail: `${root} is registered for ${space} at ${registered.map((entry) => entry.server).join(", ")} and its stack journal saved ${journal.server}` };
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
  | { kind: "unprovable"; state: ServiceProcessState; memberPid?: number; plainPid: number }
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
      return `${head} disagrees with the delivery daemon recorded beside it and was not repaired: the stack member reads ${outcome.state}${outcome.memberPid === undefined ? "" : ` (pid ${outcome.memberPid})`} and the plain record names pid ${outcome.plainPid}. Nothing was stopped, because neither record proves which process serves. To repair it yourself, ${MANUAL_REMEDY}.`;
    case "unreadable":
      return `${head} was not read: ${outcome.detail}. To repair it yourself, ${MANUAL_REMEDY}.`;
  }
}

/** Repair one folder, and say what came of it.
 *
 *  The stop and the start run under the root's whole-stack lock, which is the lock every whole-stack
 *  operation holds for its whole run (stack-journal.ts:426-432). Without it a `cotal down` starting
 *  between the stop and the start plans this member as gone, then finds it running and ends partial,
 *  while this step reports a repair. A root another operation already holds is reported, not waited
 *  on and not repaired. The records are read again under the lock, because the operation that held
 *  the root first may have been the one that settled them. */
async function repairOneFolder(folder: RepairFolder): Promise<RootOutcome> {
  const authority = repairAuthority(folder.root, folder.space);
  if (authority.kind === "none") return { kind: "agree" };
  const seen = deliveryDisagreement(folder.root, folder.space);
  if (seen.kind === "agree") return { kind: "agree" };
  if (authority.kind === "conflict") return { kind: "conflict", detail: authority.detail };
  if (seen.kind === "unprovable") return seen;
  let lock: MaintenanceLock;
  try {
    lock = acquireStackOperationLock(folder.root, "update delivery repair");
  } catch (error) {
    return { kind: "held", detail: detailOf(error) };
  }
  try {
    const held = deliveryDisagreement(folder.root, folder.space);
    if (held.kind === "agree") return { kind: "agree" };
    if (held.kind === "unprovable") return held;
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

/** Whether the scan that built the folder list saw everything it was supposed to. `incomplete`
 *  carries why, and a scan that is incomplete says so even when every folder it did reach agrees. */
type Scan = { folders: RepairFolder[]; incomplete?: string };

/** Every local folder this update works over, as root, space and broker address: the Managers the
 *  selector returned, plus the registered roots that `repairAuthority` admits.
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
 *  dropped without a word. */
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
  for (const entry of registry.entries) {
    if (typeof target.space === "string" && entry.space !== target.space) continue;
    if (typeof target.server === "string" && brokerAddressKey(entry.server) !== brokerAddressKey(target.server)) continue;
    if (repairAuthority(entry.root, entry.space).kind !== "authorized") continue;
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
