import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readdirSync, readlinkSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { systemdUserUnitDirectory } from "@cotal-ai/cli/service-systemd";
import { assertSystemdSource } from "@cotal-ai/cli/service-systemd-files";
import { acquireLock } from "@cotal-ai/core";
import { CommandFailure, isDiskFull, readLocalRecordSource } from "@cotal-ai/workspace";
import { supportedNode } from "../cotal.js";
import type { AppNode } from "./app-node.js";
import { daemonUnitName, daemonUserServiceEnv, type DaemonPaths } from "./endpoint.js";
import { recordedSourceIdentity, recordedSystemdArgv } from "./install-identity.js";
import { reloadObstacleFor, systemdProgramFiles, unitValue } from "./install-linux-repair.js";
import { readReceipt } from "./install-receipt.js";
import { publishSourceEdit, readSourceEdit } from "./install-source-edit.js";
import { daemonServeArgv, type UnitReceipt } from "./install.js";
import { removedRegistrations } from "./install-service-node.js";
import { isLinuxServiceNode, linuxServiceNodePath, nodeVersion, OTHER_SERVICE_NODE, retainLinuxServiceNode, serviceNodeProblem, systemNode } from "./service-node.js";
import { readServiceRepair, servicePolicyRepairFile, sourceDigest } from "./service-repair.js";
import { appCopy } from "./temporary-copy.js";

const START = /^ExecStart="(?:\\.|[^"\\])*"(?= )/m;

/** What the service that runs answers about itself. */
export interface RunningService { readonly pid: number; readonly acknowledgement?: 1; readonly anyServiceNode?: 1 }

/** The service goes on asking whether it is the installed one, by the rules of the version that started it, and one that isn't takes no newer version.
 *  Those rules know Cotal's own copy since 0.198.0, and only the copy of the Node the service runs on. Later ones know every copy. The process that was
 *  started adds these fields to its answers, whatever version works inside it. A version that doesn't add one doesn't have the rule. */
function knowsCopy(service: RunningService, state: string, copy: string): boolean {
  return service.anyServiceNode === 1 || (service.acknowledgement === 1 && linuxServiceNodePath(state, `/proc/${service.pid}/exe`) === copy);
}

const systemNodes = (): readonly string[] => ["/usr/bin/node", "/usr/local/bin/node"].filter(node => existsSync(node) && systemNode(node));

const numbers = (version: string) => version.split(".").map(Number) as [number, number, number];
/** The same major version and not an older one. A distribution also repairs a version without giving it another number. */
function follows(next: string, had: string): boolean {
  const [major, minor, patch] = numbers(next), [hadMajor, hadMinor, hadPatch] = numbers(had);
  return major === hadMajor && (minor - hadMinor || patch - hadPatch) >= 0;
}

interface Renewal { readonly had: string; readonly has: string }

/** The system's Node that takes the place of a copy: the newest one that follows it, when that is another file. The system can have two of one version.
 *  A copy of the one isn't replaced by the other, or every update would change it again. */
function renewed(state: string, copy: string, nodes: readonly string[]): { readonly from: string; readonly renewal: Renewal } | undefined {
  const had = nodes.length ? nodeVersion(copy) : undefined;
  if (!had) return undefined;
  const next = nodes.flatMap(from => { const has = nodeVersion(from); return has && follows(has, had) ? [{ from, renewal: { had, has } }] : []; });
  const own = next.some(({ from, renewal }) => renewal.has === had && linuxServiceNodePath(state, from) === copy);
  return next.filter(({ renewal }) => !own || renewal.has !== had).reduce<typeof next[number] | undefined>((best, one) => best && follows(best.renewal.has, one.renewal.has) ? best : one, undefined);
}

/** The app's worker that serves gives its service the Node that the app's package brought. */
export interface AppService {
  readonly node: AppNode;
  /** The start line as this installation writes it. */
  readonly serve: readonly string[];
}

/** The app runs on the Node that it was tested with: also another major version, and an older one after an older package came back. */
function brought(state: string, copy: string, node: AppNode): { readonly from: string; readonly renewal: Renewal } | undefined {
  const had = !isLinuxServiceNode(state, copy) || linuxServiceNodePath(state, node.path) === copy ? undefined : nodeVersion(copy);
  return had ? { from: node.path, renewal: { had, has: node.version } } : undefined;
}

interface Wanted {
  readonly receipt: UnitReceipt;
  readonly source: string;
  /** The Node that the service starts with now. Nothing when somebody else changed the unit file. */
  readonly node?: string;
  /** The program that the new copy is made of. */
  readonly from?: string;
  readonly renewal?: Renewal;
}

/** This account's service, when it needs another Node than the one it starts with: a copy of its own, or a newer copy. The unit file is believed only while
 *  it is as this installation wrote it. A Node that is gone is for the repair of a missing program, which an update starts with. The app from a Linux
 *  package ships its own Node, so its service isn't moved to the distribution's. Its own worker moves it to the package's. */
function wanted(paths: Pick<DaemonPaths, "state">, nodes: () => readonly string[], app?: AppService): Wanted | undefined {
  const receipt = readReceipt(paths);
  if (!receipt || (receipt.mechanism ?? "systemd-user") !== "systemd-user" || receipt.daemonHome !== undefined || receipt.unit !== daemonUnitName(undefined)) return undefined;
  const source = readLocalRecordSource(receipt.unitPath, 64 * 1024, true)?.toString("utf8");
  if (source === undefined) return undefined;
  if (sourceDigest(source) !== receipt.unitSha256) {
    if (!source.includes(join(paths.state, "service-node"))) return { receipt, source };
    const next = app && brought(paths.state, recordedSystemdArgv(source)[0] ?? "", app.node);
    return next && { receipt, source, renewal: next.renewal };
  }
  const node = recordedSystemdArgv(source)[0]!;
  if (isLinuxServiceNode(paths.state, node)) {
    const next = appCopy(systemdProgramFiles(source)[1]) ? app && brought(paths.state, node, app.node) : renewed(paths.state, node, nodes());
    return next && { receipt, source, node, ...next };
  }
  return !existsSync(node) || systemNode(node) ? undefined : { receipt, source, node, from: node };
}

/**
 * A Linux service that an older version set up starts with the Node of that day. A version manager can remove it, and then the service
 * doesn't start again. Give such a service its own copy of that Node, as every new service has. A copy gets no security updates, so it is
 * renewed from the Node that the system looks after, within the same major version.
 *
 * Only the start line changes, for the next start. Nothing is started, stopped or turned on. Whatever isn't as this installation wrote it leaves
 * the service as it is, and so does a running service that wouldn't take the new start line for its own. One line says why. An edit that is cut
 * short is finished by the next update, start or `cotal daemon status`.
 */
export async function giveServiceOwnNode(paths: Pick<DaemonPaths, "state">, report: (line: string) => void, running: () => Promise<RunningService | undefined>, nodes = systemNodes, app?: AppService): Promise<boolean> {
  const seen = process.platform === "linux" ? wanted(paths, nodes, app) : undefined;
  if (!seen) return false;
  const again = app ? "the service tries it again by itself" : "run `cotal update` again";
  const stays = (why: string, help?: string) => {
    if (seen.renewal) report(`machine daemon: the background service keeps its copy of Node.js ${seen.renewal.had}, and ${app ? "the Cotal app brings" : "this system has"} ${seen.renewal.has}: ${why.replace(/\.$/, "")}.${help ? ` ${help}.` : ""}`);
    else report(`machine daemon: the background service got no copy of its Node.js${seen.node ? ` (${seen.node})` : ""}: ${why.replace(/\.$/, "")}. It won't start again if that Node.js is removed. ${help ?? "Keep it installed"}.`);
    return false;
  };
  let service: RunningService | undefined, lock: ReturnType<typeof acquireLock>;
  try { service = await running(); }
  catch { return stays("the running service didn't answer", `Later, ${again}`); }
  try { lock = acquireLock(join(paths.state, "service-repair.lock"), { waitMs: 0, label: "service-repair" }); }
  catch { return stays("another command is changing the service", `Later, ${again}`); }
  try {
    const recorded = wanted(paths, nodes, app);
    if (!recorded) return false;
    const { receipt, source, node, from, renewal } = recorded, { state } = paths;
    if (readSourceEdit(state) || readServiceRepair(state) || readServiceRepair(state, servicePolicyRepairFile(state))) {
      return stays("another change of the service isn't finished", `Run \`cotal daemon status\`, then ${again}`);
    }
    if (node === undefined || from === undefined) return stays("its unit file was modified");
    try { assertSystemdSource(receipt.unitPath, receipt.unitSha256); }
    catch { return stays("its unit file was modified"); }
    let env: NodeJS.ProcessEnv, folder: string;
    try { env = daemonUserServiceEnv(); folder = systemdUserUnitDirectory(env); }
    catch { return stays("the systemd user manager did not answer", `Later, ${again}`); }
    if (receipt.unitPath !== join(folder, receipt.unit)) return stays("its unit file is outside the user manager's unit directory");
    // The installation is told by its entry. The Node that runs this command doesn't matter: the service goes on with the one it had.
    if (!recordedSourceIdentity(receipt, "systemd-user", [node, ...(app?.serve ?? daemonServeArgv(undefined)).slice(1)]).same) return stays("it belongs to another Cotal installation", "Update that installation");
    const obstacle = reloadObstacleFor(receipt, env);
    if (obstacle) return stays(obstacle, obstacle.includes("pending reload") ? `Run \`systemctl --user daemon-reload\`, then ${again}` : undefined);
    let copy: string, kept: boolean;
    try {
      // The file that systemd would start next time, opened once, so it is one file from the digest to the copy.
      const opened = openSync(from, constants.O_RDONLY | constants.O_NONBLOCK);
      try {
        if (!fstatSync(opened).isFile()) return stays("it is not a regular file");
        const program = `/proc/self/fd/${opened}`;
        copy = linuxServiceNodePath(state, program);
        if (service && !knowsCopy(service, state, copy)) return stays(`the running service was started by an older Cotal version${renewal ? "" : " or on another Node.js"}`, `After its next start, ${again}`);
        kept = existsSync(copy);
        retainLinuxServiceNode(state, copy, made => {
          // The service has never used it, so one that doesn't answer in time isn't enough here.
          let version = "";
          const problem = serviceNodeProblem(made, undefined, found => supportedNode(version = found));
          if (!problem && renewal && !(app ? version === renewal.has : follows(version, renewal.had))) return { said: "It was replaced meanwhile.", sure: true };
          return problem && { ...problem, sure: true };
        }, program);
      } finally { closeSync(opened); }
    } catch (error) {
      return isDiskFull(error) ? stays("there is no room for it on the disk", `Free about 150 MB, then ${again}`) : stays((error as Error).message);
    }
    const next = source.replace(START, () => `ExecStart=${unitValue(copy, true)}`);
    try {
      if (JSON.stringify(recordedSystemdArgv(next)) !== JSON.stringify([copy, ...recordedSystemdArgv(source).slice(1)])) throw new Error("its start line could not be changed");
      publishSourceEdit(paths, receipt, source, next, env);
    } catch (error) {
      if (readSourceEdit(state)) {
        report(`machine daemon: the background service gets ${renewal ? "a new" : "its own"} copy of Node.js, but that change isn't finished. ${app ? "`cotal daemon status` finishes it." : "The next `cotal update` finishes it, and `cotal daemon status` does it now."}`);
        return false;
      }
      if (!kept) rmSync(copy, { force: true });
      return stays((error as Error).message);
    }
    report(`machine daemon: from its next start on, the background service uses ${renewal ? `${app ? "the Node.js that the Cotal app brings" : "a new copy of this system's Node.js"}, ${renewal.has}` : "its own copy of Node.js"}.`);
    return true;
  } finally { lock.release(); }
}

/** Copies that nothing needs any more go, so a newer Node doesn't take another 120 MB each time. A copy stays while the unit file or a record beside
 *  the service names it, while the service runs on that Node, and while a process was started from it. When a record or the service can't be read,
 *  all stay. A process of another user can't be read and doesn't count. */
export async function removeOldServiceNodes(paths: Pick<DaemonPaths, "state">, running: () => Promise<RunningService | undefined>): Promise<void> {
  const { state } = paths, store = join(state, "service-node");
  if (process.platform !== "linux" || !lstatSync(store, { throwIfNoEntry: false })?.isDirectory()) return;
  // A copy that was cut short leaves its folder. Making one takes seconds, so after an hour nobody works on it.
  for (const name of readdirSync(store).filter(name => /^\.node-\w{6}$/.test(name))) {
    const folder = join(store, name), seen = lstatSync(folder);
    if (seen.isDirectory() && seen.uid === process.getuid!() && Date.now() - seen.mtimeMs > 3_600_000) rmSync(folder, { recursive: true, force: true });
  }
  const copies = () => readdirSync(store).filter(name => isLinuxServiceNode(state, join(store, name)));
  if (copies().length < 2) return;
  const service = await running(), lock = acquireLock(join(state, "service-repair.lock"), { waitMs: 0, label: "service-repair" });
  try {
    const receipt = readReceipt(paths);
    if (!receipt) return;
    const texts = [receipt.unitPath, ...readdirSync(state).filter(name => name.endsWith(".json")).map(name => join(state, name))].map(file => readLocalRecordSource(file, 16 * 1024 * 1024)?.toString("utf8") ?? "");
    const used = new Set(readdirSync("/proc").filter(name => /^\d+$/.test(name)).map(pid => { try { return readlinkSync(`/proc/${pid}/exe`); } catch { return ""; } }));
    if (service) used.add(linuxServiceNodePath(state, `/proc/${service.pid}/exe`));
    if (!texts[0]!.includes(store)) return;
    for (const name of copies()) {
      const copy = join(store, name), seen = lstatSync(copy);
      if (seen.isFile() && seen.uid === process.getuid!() && !used.has(copy) && !texts.some(text => text.includes(name))) rmSync(copy);
    }
  } finally { lock.release(); }
}

/** Why this version can't take over the recorded service: the Node that the service runs on, or the one it starts with next, is too old for it. Nothing when
 *  both are new enough, when a version can't be read, and when the service belongs to another installation. */
export function serviceNodeTooOld(paths: Pick<DaemonPaths, "state">, serveArgv: readonly string[], running?: string): CommandFailure | undefined {
  if (process.platform !== "linux") return undefined;
  let next: string;
  try {
    const receipt = readReceipt(paths)!;
    next = recordedSystemdArgv(readLocalRecordSource(receipt.unitPath, 64 * 1024, true)!.toString("utf8"))[0]!;
    if (!recordedSourceIdentity(receipt, "systemd-user", [next, ...serveArgv.slice(1)]).same) return undefined;
  } catch { return undefined; }
  const tooOld = (node: string) => { const version = nodeVersion(node); return version && !supportedNode(version) ? version : undefined; };
  const starts = tooOld(next), runs = running === undefined ? undefined : tooOld(running);
  if (!starts && !runs) return undefined;
  const said = `The background service ${starts ? "starts with" : "runs on"} Node.js ${starts ?? runs}, and this Cotal needs a newer one. Nothing was changed.`;
  if (!starts) return new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", `${said} After the service's next start, run \`cotal update --self\` again.`);
  const removed = removedRegistrations(dirname(paths.state));
  return new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", `${said} ${systemNode(next) ? "Update your system's Node.js, then"
    : `${OTHER_SERVICE_NODE}, then run \`cotal daemon uninstall --yes && cotal daemon install\`.${removed ? ` ${removed}` : ""} After that,`} run \`cotal update --self\` again.`);
}
