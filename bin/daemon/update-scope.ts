/** Move only the authenticated updater pair out of the daemon's stop boundary. */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { processStatFields } from "@cotal-ai/seat";
import { claimUpdateClosureAccess, homeCotalDir, inspectGlobalUpdateChild, isWaitingRestore, logicalExecutionEntry, readUpdateRecovery } from "@cotal-ai/workspace";
import { updateRuntime } from "@cotal-ai/cli/update";
import { queryDaemon } from "./client.js";
import { checkDir, daemonPaths } from "./endpoint.js";
import { installedDaemonIdentity, planUninstall, unitReceiptFile } from "./install.js";
import { recordedSourceMarked, recordedSystemdArgv } from "./install-identity.js";
import { readReceipt } from "./install-receipt.js";
import { boundedLinuxUpdater } from "./update-linux.js";
import { windowsUpdateFinished } from "./update-windows.js";
import { processBirth, readLifetimeRecord } from "./lifetime.js";

function run(file: string, args: string[]): string {
  return execFileSync(file, args, { encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "pipe"] }).trim();
}
function property(unit: string, name: string): string {
  return run("systemctl", ["--user", "--no-ask-password", "show", unit, `--property=${name}`, "--value"]);
}
function group(pid: number): string {
  const rows = readFileSync(`/proc/${pid}/cgroup`, "utf8").trim().split("\n").filter(row => row.startsWith("0::"));
  if (rows.length !== 1) throw new Error("automatic update custody requires unified cgroup v2");
  return rows[0]!.slice(3);
}
const pause = () => new Promise(resolve => setTimeout(resolve, 50));

function retainedUpdaterNode(pid: number): boolean {
  try {
    const runtime = dirname(process.execPath);
    const store = join(homeCotalDir(), "daemon", "daemon-runtimes");
    if (dirname(runtime) !== store || !/^[a-f0-9]{64}$/.test(basename(runtime)) || basename(process.execPath) !== "cotal-node") return false;
    for (const dir of [homeCotalDir(), dirname(store), store, runtime]) checkDir(dir);
    const file = lstatSync(process.execPath, { bigint: true }), running = statSync(`/proc/${pid}/exe`, { bigint: true });
    return file.isFile() && file.uid === BigInt(process.getuid!()) && (file.mode & 0o777n) === 0o700n && file.nlink === 1n
      && file.dev === running.dev && file.ino === running.ino;
  } catch { return false; }
}

function nativeWorkerParent(pid: number, unit: string, child: number): boolean {
  const birth = pid > 1 ? processBirth(pid) : undefined;
  if (!birth || statSync(`/proc/${pid}`).uid !== process.getuid!()) return false;
  const controlGroup = group(pid), workerUnit = controlGroup.split("/").at(-1);
  return Boolean(workerUnit && /^cotal-daemon-worker-[a-f0-9]+-[a-f0-9]+\.service$/.test(workerUnit)
    && property(workerUnit, "MainPID") === String(pid) && property(workerUnit, "ControlGroup") === controlGroup
    && property(workerUnit, "Transient") === "yes" && property(workerUnit, "BindsTo").split(/\s+/).includes(unit)
    && group(child) === controlGroup && processBirth(pid) === birth && processStatFields(child)?.[1] === String(pid));
}

function recordedUpdaterService(plan: ReturnType<typeof planUninstall>): string[] {
  if (plan.mechanism !== "systemd-user") throw new Error("automatic update does not own this systemd installation");
  const receipt = readReceipt(daemonPaths());
  const source = readFileSync(plan.unitPath, "utf8");
  if (!receipt || receipt.unitPath !== plan.unitPath || createHash("sha256").update(source).digest("hex") !== receipt.unitSha256 || !recordedSourceMarked(receipt, plan.mechanism))
    throw new Error("automatic update service has no verified native launch marker");
  const argv = recordedSystemdArgv(source);
  const entry = logicalExecutionEntry();
  if (!entry || argv.at(-3) !== entry || argv.at(-2) !== "daemon" || argv.at(-1) !== "serve")
    throw new Error("automatic update service does not name this installed CLI");
  return argv;
}

async function workerServiceStillOwnsEndpoint(plan: ReturnType<typeof planUninstall>): Promise<void> {
  const paths = daemonPaths();
  const lifetime = readLifetimeRecord(paths.lock);
  const daemon = await queryDaemon({ paths });
  if (!daemon.ok || daemon.result.hostedHandoff !== true || !lifetime?.start || daemon.result.pid !== lifetime.pid
    || processBirth(lifetime.pid) !== lifetime.start || property(plan.unit, "MainPID") !== String(lifetime.pid)
    || property(plan.unit, "FragmentPath") !== plan.unitPath || group(lifetime.pid) !== property(plan.unit, "ControlGroup"))
    throw new Error("automatic update service does not own the active daemon endpoint");
}

/** Use the verified unit's original launch coordinates only for a native worker's own updater. */
export async function automaticWorkerServiceArgv(): Promise<string[] | undefined> {
  if (process.platform !== "linux" || process.env.COTAL_AUTO_UPDATE !== "1" || !retainedUpdaterNode(process.pid)) return;
  const paths = daemonPaths();
  if (boundedLinuxUpdater()) {
    const plan = planUninstall(paths, undefined);
    await workerServiceStillOwnsEndpoint(plan);
    return recordedUpdaterService(plan);
  }
  const parent = process.ppid;
  if (!retainedUpdaterNode(parent)) return;
  const plan = planUninstall(paths, undefined);
  if (!nativeWorkerParent(parent, plan.unit, process.pid))
    throw new Error("automatic update worker is not bound to the recorded service");
  await workerServiceStillOwnsEndpoint(plan);
  if (process.ppid !== parent || !retainedUpdaterNode(parent) || !nativeWorkerParent(parent, plan.unit, process.pid))
    throw new Error("automatic update worker changed during service verification");
  return recordedUpdaterService(plan);
}

/** The old parent retains all restart, result, and rollback decisions. */
export async function adoptAutomaticUpdateChild(): Promise<boolean | void> {
  if (process.env.COTAL_AUTO_UPDATE !== "1" || process.platform !== "linux") return;
  const parent = process.ppid;
  const self = process.pid;
  const births = [processBirth(self), processBirth(parent)];
  if (parent <= 1 || births.some(value => !value)) throw new Error("updater process births are unavailable");
  const prefix = updateRuntime.installPrefix();
  if (!prefix) throw new Error("automatic update custody requires a verified global installation");
  const rootResult = updateRuntime.npm(["root", "-g", "--prefix", prefix]);
  if (rootResult.status !== 0 || !rootResult.stdout.trim()) throw new Error("cannot resolve the installed global root for update custody");
  const root = rootResult.stdout.trim();
  let markerNonce: string | undefined;
  function authenticate(): boolean {
    if (process.ppid !== parent || process.env.COTAL_UPDATE_PARENT !== String(parent) || process.env.COTAL_UPDATE_TARGET_VERSION !== updateRuntime.version()) throw new Error("update child binding changed");
    for (const [index, pid] of [self, parent].entries()) {
      if (statSync(`/proc/${pid}`).uid !== process.getuid!() || processBirth(pid) !== births[index]) throw new Error("updater UID or process birth changed");
    }
    const recovery = readUpdateRecovery();
    const owner = recovery?.owner;
    if (!owner || owner.pid !== parent || owner.start !== births[1] || owner.start !== process.env.COTAL_UPDATE_CLOSURE_START || owner.nonce !== process.env.COTAL_UPDATE_CLOSURE_NONCE || process.env.COTAL_UPDATE_CLOSURE_OWNER !== String(parent)) throw new Error("update journal does not authenticate this parent");
    const release = claimUpdateClosureAccess();
    release();
    const custody = inspectGlobalUpdateChild(root);
    if (custody.owner.state !== "active" || custody.owner.owner.pid !== parent || custody.owner.owner.start !== births[1]) throw new Error("global update lock does not authenticate this parent");
    const child = custody.child;
    if (!child || child.owner !== parent || child.operation !== "global reconcile" || child.phase === "ambiguous" || child.ownerStart !== births[1] || (markerNonce !== undefined && markerNonce !== child.nonce)) throw new Error("global reconcile marker changed or does not authenticate this parent");
    markerNonce = child.nonce;
    if (child.phase === "pending") return false;
    if (child.pid !== self || child.start !== births[0] || child.intermediary) throw new Error("global reconcile marker does not identify this child");
    return true;
  }
  const publicationDeadline = Date.now() + 5000;
  while (!authenticate()) {
    if (Date.now() >= publicationDeadline) throw new Error("parent did not publish its live reconcile child within five seconds");
    await pause();
  }
  const paths = daemonPaths();
  if (isWaitingRestore(readUpdateRecovery())) {
    const current = await queryDaemon({ paths });
    // This branch never requests a restart. The parent still verifies daemon readiness.
    if (current.ok && current.result.version === updateRuntime.version() && authenticate()) return false;
  }
  const receipt = readFileSync(unitReceiptFile(paths), "utf8");
  const plan = planUninstall(paths, process.env.COTAL_DAEMON_HOME);
  const token = createHash("sha256").update(`${receipt}\0${parent}\0${births[1]}\0${process.env.COTAL_UPDATE_CLOSURE_NONCE}`).digest("hex");
  const scope = `cotal-update-${token.slice(0, 32)}.scope`;
  const description = `Cotal update ${token}`;
  // A rollback child inherits the authenticated scope even when the target daemon cannot start.
  const inheritedScope = group(parent).endsWith(`/${scope}`) && property(scope, "Description") === description && property(scope, "Transient") === "yes"
    && property(scope, "ActiveState") === "active" && group(parent) === property(scope, "ControlGroup") && group(self) === group(parent);
  const workerPid = Number(processStatFields(parent)?.[1]);
  const worker = !inheritedScope && nativeWorkerParent(workerPid, plan.unit, parent) && group(self) === group(parent) && authenticate();
  const retained = retainedUpdaterNode(self) && retainedUpdaterNode(parent) && (inheritedScope || worker && retainedUpdaterNode(workerPid));
  const expectedArgv = retained ? recordedUpdaterService(plan) : undefined;
  if (plan.mechanism !== "systemd-user" || !installedDaemonIdentity(paths, process.env.COTAL_DAEMON_HOME, expectedArgv).same) throw new Error("automatic update does not own this systemd installation");
  if (inheritedScope) {
    if (!authenticate()) throw new Error("live child marker changed after scope inheritance");
    return true;
  }
  const daemon = await queryDaemon({ paths });
  const lifetime = readLifetimeRecord(paths.lock);
  if (!daemon.ok || !lifetime?.start || daemon.result.pid !== lifetime.pid || processBirth(lifetime.pid) !== lifetime.start || statSync(`/proc/${lifetime.pid}`).uid !== process.getuid!() || [self, parent].includes(lifetime.pid)) throw new Error("daemon lifetime does not authenticate the native MainPID");
  const serviceGroup = property(plan.unit, "ControlGroup");
  function nativeIdentity(): void {
    if (readFileSync(unitReceiptFile(paths), "utf8") !== receipt || !installedDaemonIdentity(paths, process.env.COTAL_DAEMON_HOME, expectedArgv).same || property(plan.unit, "MainPID") !== String(lifetime!.pid) || processBirth(lifetime!.pid) !== lifetime!.start || group(lifetime!.pid) !== serviceGroup) throw new Error("native daemon ownership changed during update adoption");
  }
  nativeIdentity();
  if (!serviceGroup || property(plan.unit, "FragmentPath") !== plan.unitPath) throw new Error("loaded native unit does not match its recorded service");
  const parentGroup = group(parent);
  const childGroup = group(self);
  if ((parentGroup === serviceGroup || worker) && childGroup === parentGroup) {
    const accepted = run("busctl", ["--user", "--no-pager", "--timeout=15s", "call", "org.freedesktop.systemd1", "/org/freedesktop/systemd1", "org.freedesktop.systemd1.Manager", "StartTransientUnit", "ssa(sv)a(sa(sv))", scope, "fail", "2", "Description", "s", description, "PIDs", "au", "2", String(self), String(parent), "0"]);
    if (!/^o "\/org\/freedesktop\/systemd1\/job\/\d+"$/.test(accepted)) throw new Error(`scope start outcome is unknown: ${accepted}`);
  } else {
    // Retry children inherit the original parent's scope. Never create a new scope on retry.
    if (property(scope, "Description") !== description || property(scope, "Transient") !== "yes" || parentGroup !== property(scope, "ControlGroup") || childGroup !== parentGroup) throw new Error("updater pair is neither in its owned service nor its authenticated transaction scope");
  }
  const deadline = Date.now() + 20_000;
  for (;;) {
    if (!authenticate()) throw new Error("live child marker reverted to pending");
    nativeIdentity();
    const scopeGroup = property(scope, "ControlGroup");
    if (scopeGroup && scopeGroup !== serviceGroup && !scopeGroup.startsWith(`${serviceGroup}/`) && property(scope, "Description") === description && property(scope, "Transient") === "yes" && property(scope, "ActiveState") === "active" && ["", "0"].includes(property(scope, "Job").split(" ")[0]!) && group(self) === scopeGroup && group(parent) === scopeGroup) {
      if (!authenticate()) throw new Error("live child marker changed after scope completion");
      nativeIdentity();
      console.log(`automatic update custody: parent ${parent} and child ${self} in ${scope}`);
      return true;
    }
    if (Date.now() >= deadline) throw new Error("scope job completion and stable updater membership were not established");
    await pause();
  }
}

/** Activation may retire the daemon while the updater is still awaiting the next generation. */
export function automaticUpdateOutsideDaemon(): boolean {
  try {
    // The helper on Windows is a scheduled task of its own, which the end of the service does not touch.
    if (process.platform === "win32") return windowsUpdateFinished();
    const recovery = readUpdateRecovery();
    const owner = recovery?.owner;
    if (recovery?.admission?.disposition !== "retain-hosted" || recovery.phase !== "verified-ready" || !owner || processBirth(owner.pid) !== owner.start) return false;
    const receipt = readFileSync(unitReceiptFile(daemonPaths()), "utf8");
    const token = createHash("sha256").update(`${receipt}\0${owner.pid}\0${owner.start}\0${owner.nonce}`).digest("hex");
    const scope = `cotal-update-${token.slice(0, 32)}.scope`;
    const controlGroup = group(owner.pid);
    return controlGroup.endsWith(`/${scope}`) && controlGroup !== group(process.pid) && property(scope, "Description") === `Cotal update ${token}`
      && property(scope, "Transient") === "yes" && property(scope, "ControlGroup") === controlGroup;
  } catch { return false; }
}
