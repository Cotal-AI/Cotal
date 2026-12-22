import { accessSync, constants, existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { inspectLock, type HeldLock, type LockInspection } from "@cotal-ai/core";
import { CommandFailure, readLocalRecordSource } from "@cotal-ai/workspace";
import type { DaemonPaths } from "./endpoint.js";
import { recordedSourceIdentity, recordedSystemdArgv } from "./install-identity.js";
import type { UnitReceipt } from "./install.js";
import { isLinuxServiceNode, linuxServiceNodePath, retainLinuxServiceNode, verifyLinuxServiceNode } from "./service-node.js";

export function recoverLinuxServiceNode(state: string, unitPath: string): void {
  const node = recordedSystemdArgv(readFileSync(unitPath, "utf8"))[0]!;
  if (isLinuxServiceNode(state, node)) retainLinuxServiceNode(state, node);
}

/** Which plan reads the home: the real install with the lock it holds, and whether it could list the home as found before its
 *  create, or the dry run with none. */
export type HomeRead = HeldRead | { readonly dryRun: true };
/** The real install's read: the lock it holds, and whether the home was listable as found before its create. */
export type HeldRead = { readonly held: HeldLock; readonly listable: boolean };

/** Whether this user can list `state` as it is now: EACCES or EPERM is "not-listable", ENOENT is "absent", and any other
 *  error is thrown as it is. */
export function listedAsFound(state: string): "listable" | "not-listable" | "absent" {
  try { readdirSync(state); return "listable"; }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EACCES" || code === "EPERM") return "not-listable";
    if (code === "ENOENT") return "absent";
    throw error;
  }
}

/** Whether the daemon home, read now, holds nothing but its lock. A home its owner cannot list, read now or, for the real
 *  install, as found before its create, is not. With the held lock, its single entry must be that lock, which inspectLock
 *  reads active with the held nonce. In the dry run it may be absent or empty, or its single entry the lock, which
 *  inspectLock reads stale; a lock a live process holds is not, since the real install could not take it. An entry
 *  inspectLock reads absent, or an inspectLock that throws, is not either. */
function homeLost(state: string, read: HomeRead): boolean {
  if ("held" in read && !read.listable) return false;
  const found = listedAsFound(state);
  if (found === "absent") return "dryRun" in read;
  if (found === "not-listable") return false;
  const entries = readdirSync(state);
  if (entries.length === 0) return "dryRun" in read;
  if (entries.length !== 1 || entries[0] !== "service-repair.lock") return false;
  let lock: LockInspection;
  try { lock = inspectLock(join(state, "service-repair.lock")); } catch { return false; }
  if ("held" in read) return lock.state === "active" && lock.owner.nonce === read.held.nonce;
  return lock.state === "stale";
}

/** A missing service Node copy is tolerated while the home is absent. For the install's own plan (`homeRead`), it is also
 *  tolerated when the home holds nothing but its lock, as homeLost reads it; any other entry is state, and it is refused.
 *  In the dry run, a home homeLost counts lost whose only fault is a mode that still lets its owner list it as found, which
 *  checkDir refuses as DIR_WRONG_MODE after
 *  its symlink, type and owner checks, is tolerated too: the real install's create sets that mode to 0700 before its plan.
 *  An explicit --daemon-home at that mode is refused earlier, by the command's target() checkDir, so this reaches only the
 *  default home. */
export function renderRecoveredLinuxUnit<T>(state: string, unitPath: string, render: (node?: string) => T, homeRead?: HomeRead): T {
  const recoveredSource = readLocalRecordSource(unitPath, 64 * 1024, true)?.toString("utf8");
  if (!recoveredSource) throw new Error("the surviving daemon source could not be read");
  const existingNode = recordedSystemdArgv(recoveredSource)[0]!;
  const retained = isLinuxServiceNode(state, existingNode) ? existingNode : undefined;
  const rendered = render(retained);
  if (retained && retained !== linuxServiceNodePath(state)) throw new Error("the retained service runtime does not match this Node");
  if (retained) {
    try { verifyLinuxServiceNode(state, retained); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const lost = () => homeRead !== undefined && homeLost(state, homeRead);
      if (code === "ENOENT" && (!existsSync(state) || lost())) return rendered;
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
