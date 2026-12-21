import { accessSync, constants, existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { CommandFailure, readLocalRecordSource } from "@cotal-ai/workspace";
import type { DaemonPaths } from "./endpoint.js";
import { recordedSourceIdentity, recordedSystemdArgv } from "./install-identity.js";
import type { UnitReceipt } from "./install.js";
import { isLinuxServiceNode, linuxServiceNodePath, retainLinuxServiceNode, verifyLinuxServiceNode } from "./service-node.js";

export function recoverLinuxServiceNode(state: string, unitPath: string): void {
  const node = recordedSystemdArgv(readFileSync(unitPath, "utf8"))[0]!;
  if (isLinuxServiceNode(state, node)) retainLinuxServiceNode(state, node);
}

/** The install lock's own files: the lock, its reclaim sentinel and its temporary publish names (packages/core advisory-lock). */
const LOCK_FILES = /^service-repair\.lock(?:\.reclaim|\.[0-9a-f]{16}\.tmp)?$/;

/** Whether the daemon home is absent or holds nothing but the install lock's own files, read now. */
function homeLost(state: string): boolean {
  try { return readdirSync(state).every(entry => LOCK_FILES.test(entry)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return true; throw error; }
}

/** A missing service Node copy is tolerated while the home is absent. For the install's own plan (`planned`), it is also
 *  tolerated when the home holds nothing but the install lock's own files; any other entry is state, and it is refused. */
export function renderRecoveredLinuxUnit<T>(state: string, unitPath: string, render: (node?: string) => T, planned = false): T {
  const recoveredSource = readLocalRecordSource(unitPath, 64 * 1024, true)?.toString("utf8");
  if (!recoveredSource) throw new Error("the surviving daemon source could not be read");
  const existingNode = recordedSystemdArgv(recoveredSource)[0]!;
  const retained = isLinuxServiceNode(state, existingNode) ? existingNode : undefined;
  const rendered = render(retained);
  if (retained && retained !== linuxServiceNodePath(state)) throw new Error("the retained service runtime does not match this Node");
  if (retained) {
    try { verifyLinuxServiceNode(state, retained); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT" || (existsSync(state) && !(planned && homeLost(state)))) throw error; }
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
  return recorded && isLinuxServiceNode(state, recorded) && recorded === linuxServiceNodePath(state) ? recorded : undefined;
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
