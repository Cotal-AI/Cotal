import { closeSync, constants, existsSync, fstatSync, openSync, realpathSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { systemdUserUnitDirectory } from "@cotal-ai/cli/service-systemd";
import { assertSystemdSource } from "@cotal-ai/cli/service-systemd-files";
import { acquireLock } from "@cotal-ai/core";
import { isDiskFull, readLocalRecordSource } from "@cotal-ai/workspace";
import { supportedNode } from "../cotal.js";
import { daemonUnitName, daemonUserServiceEnv, type DaemonPaths } from "./endpoint.js";
import { recordedSourceIdentity, recordedSystemdArgv } from "./install-identity.js";
import { reloadObstacleFor, unitValue } from "./install-linux-repair.js";
import { readReceipt } from "./install-receipt.js";
import { publishSourceEdit, readSourceEdit } from "./install-source-edit.js";
import { daemonServeArgv } from "./install.js";
import { isLinuxServiceNode, linuxServiceNodePath, retainLinuxServiceNode, serviceNodeProblem } from "./service-node.js";
import { readServiceRepair, servicePolicyRepairFile, sourceDigest } from "./service-repair.js";

const START = /^ExecStart="(?:\\.|[^"\\])*"(?= )/m;
const AGAIN = "run `cotal update` again";

/** What the service that runs answers about itself. */
export interface RunningService { readonly pid: number; readonly acknowledgement?: 1 }

/** The service goes on asking whether it is the installed one, by the rules of the version that started it, and one that isn't takes no newer version.
 *  Those rules know Cotal's own copy since 0.198.0, and only the copy of the Node the service runs on. The process that was started adds this field to
 *  its answers since 0.207.0, whatever version works inside it. */
function knowsCopy(service: RunningService, state: string, copy: string): boolean {
  return service.acknowledgement === 1 && linuxServiceNodePath(state, `/proc/${service.pid}/exe`) === copy;
}

/** A Node that the system looks after: root's file below /usr, by a path below /usr. The distribution updates it there, and a copy wouldn't get that. */
function systemNode(node: string): boolean {
  const file = realpathSync(node);
  return node.startsWith("/usr/") && file.startsWith("/usr/") && statSync(file).uid === 0;
}

/** This account's service, when it starts with a Node that is neither Cotal's own copy nor the system's. The unit file is believed only while it is as this
 *  installation wrote it. A Node that is gone is for the repair of a missing program, which an update starts with. */
function onAnotherNode(paths: Pick<DaemonPaths, "state">) {
  const receipt = readReceipt(paths);
  if (!receipt || (receipt.mechanism ?? "systemd-user") !== "systemd-user" || receipt.daemonHome !== undefined || receipt.unit !== daemonUnitName(undefined)) return undefined;
  const source = readLocalRecordSource(receipt.unitPath, 64 * 1024, true)?.toString("utf8");
  if (source === undefined) return undefined;
  if (sourceDigest(source) !== receipt.unitSha256) return source.includes(join(paths.state, "service-node")) ? undefined : { receipt, source };
  const node = recordedSystemdArgv(source)[0]!;
  return isLinuxServiceNode(paths.state, node) || !existsSync(node) || systemNode(node) ? undefined : { receipt, source, node };
}

/**
 * A Linux service that an older version set up starts with the Node of that day. A version manager can remove it, and then the service
 * doesn't start again. Give such a service its own copy of that Node, as every new service has.
 *
 * Only the start line changes, for the next start. Nothing is started, stopped or turned on. Whatever isn't as this installation wrote it leaves
 * the service as it is, and so does a running service that wouldn't take the new start line for its own. One line says why. An edit that is cut
 * short is finished by the next update, start or `cotal daemon status`.
 */
export async function giveServiceOwnNode(paths: Pick<DaemonPaths, "state">, report: (line: string) => void, running: () => Promise<RunningService | undefined>): Promise<boolean> {
  const seen = process.platform === "linux" ? onAnotherNode(paths) : undefined;
  if (!seen) return false;
  const stays = (why: string, help = "Keep it installed") => {
    report(`machine daemon: the background service got no copy of its Node.js${seen.node ? ` (${seen.node})` : ""}: ${why.replace(/\.$/, "")}. It won't start again if that Node.js is removed. ${help}.`);
    return false;
  };
  let service: RunningService | undefined, lock: ReturnType<typeof acquireLock>;
  try { service = await running(); }
  catch { return stays("the running service didn't answer", `Later, ${AGAIN}`); }
  try { lock = acquireLock(join(paths.state, "service-repair.lock"), { waitMs: 0, label: "service-repair" }); }
  catch { return stays("another command is changing the service", `Later, ${AGAIN}`); }
  try {
    const recorded = onAnotherNode(paths);
    if (!recorded) return false;
    const { receipt, source, node } = recorded, { state } = paths;
    if (readSourceEdit(state) || readServiceRepair(state) || readServiceRepair(state, servicePolicyRepairFile(state))) {
      return stays("another change of the service isn't finished", `Run \`cotal daemon status\`, then ${AGAIN}`);
    }
    if (node === undefined) return stays("its unit file was modified");
    try { assertSystemdSource(receipt.unitPath, receipt.unitSha256); }
    catch { return stays("its unit file was modified"); }
    let env: NodeJS.ProcessEnv, folder: string;
    try { env = daemonUserServiceEnv(); folder = systemdUserUnitDirectory(env); }
    catch { return stays("the systemd user manager did not answer", `Later, ${AGAIN}`); }
    if (receipt.unitPath !== join(folder, receipt.unit)) return stays("its unit file is outside the user manager's unit directory");
    // The installation is told by its entry. The Node that runs this command doesn't matter: the service goes on with the one it had.
    if (!recordedSourceIdentity(receipt, "systemd-user", [node, ...daemonServeArgv(undefined).slice(1)]).same) return stays("it belongs to another Cotal installation", "Update that installation");
    const obstacle = reloadObstacleFor(receipt, env);
    if (obstacle) return stays(obstacle, obstacle.includes("pending reload") ? `Run \`systemctl --user daemon-reload\`, then ${AGAIN}` : undefined);
    let copy: string, kept: boolean;
    try {
      // The file that systemd would start next time, opened once, so it is one file from the digest to the copy.
      const opened = openSync(node, constants.O_RDONLY | constants.O_NONBLOCK);
      try {
        if (!fstatSync(opened).isFile()) return stays("it is not a regular file");
        const program = `/proc/self/fd/${opened}`;
        copy = linuxServiceNodePath(state, program);
        if (service && !knowsCopy(service, state, copy)) return stays("the running service was started by an older Cotal version or on another Node.js", `After its next start, ${AGAIN}`);
        kept = existsSync(copy);
        retainLinuxServiceNode(state, copy, made => {
          // The service has never used it, so one that doesn't answer in time isn't enough here.
          const problem = serviceNodeProblem(made, undefined, supportedNode);
          return problem && { ...problem, sure: true };
        }, program);
      } finally { closeSync(opened); }
    } catch (error) {
      return isDiskFull(error) ? stays("there is no room for it on the disk", `Free about 150 MB, then ${AGAIN}`) : stays((error as Error).message);
    }
    const next = source.replace(START, () => `ExecStart=${unitValue(copy, true)}`);
    try {
      if (JSON.stringify(recordedSystemdArgv(next)) !== JSON.stringify([copy, ...recordedSystemdArgv(source).slice(1)])) throw new Error("its start line could not be changed");
      publishSourceEdit(paths, receipt, source, next, env);
    } catch (error) {
      if (readSourceEdit(state)) {
        report("machine daemon: the background service gets its own copy of Node.js, but that change isn't finished. The next `cotal update` finishes it, and `cotal daemon status` does it now.");
        return false;
      }
      if (!kept) rmSync(copy, { force: true });
      return stays((error as Error).message);
    }
    report("machine daemon: from its next start on, the background service uses its own copy of Node.js.");
    return true;
  } finally { lock.release(); }
}
