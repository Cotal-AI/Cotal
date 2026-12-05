import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, lstatSync, readFileSync, rmSync, statSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { acquireLock, writeSecretFileAtomic } from "@cotal-ai/core";
import { assertSystemdSource, systemdUserUnitDirectory } from "@cotal-ai/cli";
import { CommandFailure, logicalExecutionEntry, readLocalRecordSource } from "@cotal-ai/workspace";
import { queryDaemon } from "./client.js";
import { daemonPaths, daemonUserServiceEnv, type DaemonPaths } from "./endpoint.js";
import { recordedSystemdArgv } from "./install-identity.js";
import { observeSystemdRepairUnit, unitValue } from "./install-linux-repair.js";
import { nativeRun } from "./install-native-run.js";
import { readReceipt } from "./install-receipt.js";
import { publishSourceEdit } from "./install-source-edit.js";
import { recordedUnit, type UnitReceipt } from "./install.js";
import { processBirth, readLifetimeRecord } from "./lifetime.js";
import { assertServiceRepairPair, sourceDigest, validServiceRepairPair, type ServiceRepairPair } from "./service-repair.js";
import { isLinuxServiceNode, linuxServiceNodePath, retainLinuxServiceNode, verifyLinuxServiceNode } from "./service-node.js";

const execute = promisify(execFile);
const migrationFile = (state: string) => join(state, "service-node-migration.json");
const unchanged = "Cotal left the background service’s Node unchanged";
const sourceLine = /^ExecStart="(?:\\.|[^"\\])*"(?= )/m;

function nodeCommand(source: string, home?: string) {
  const [node, flag, entry, ...suffix] = recordedSystemdArgv(source);
  const expectedSuffix = ["daemon", "serve", ...(home === undefined ? [] : ["--daemon-home", home])];
  if (!node || !isAbsolute(node) || !entry || entry !== logicalExecutionEntry() || flag !== "--max-semi-space-size=1" || JSON.stringify(suffix) !== JSON.stringify(expectedSuffix) || !sourceLine.test(source))
    throw new Error("the service does not use this installation’s standard start command");
  return { node, flag, entry };
}

function migrationRecord(paths: Pick<DaemonPaths, "state">): ServiceRepairPair | undefined {
  const bytes = readLocalRecordSource(migrationFile(paths.state), 256 * 1024, true);
  if (!bytes) return;
  const record = JSON.parse(bytes.toString()) as ServiceRepairPair;
  if (!record || !validServiceRepairPair(record)) throw new Error("the background service’s previous Node could not be verified");
  const old = nodeCommand(record.previousSource, record.receipt.daemonHome);
  const next = nodeCommand(record.nextSource, record.receipt.daemonHome);
  if (isLinuxServiceNode(paths.state, old.node) || !isLinuxServiceNode(paths.state, next.node) || record.nextSource !== replaceNode(record.previousSource, next.node))
    throw new Error("the background service’s Node change could not be verified");
  return record;
}

function replaceNode(source: string, node: string): string {
  return source.replace(sourceLine, () => `ExecStart=${unitValue(node, true)}`);
}

function verifiedSource(receipt: UnitReceipt): string {
  assertSystemdSource(receipt.unitPath, receipt.unitSha256);
  const source = readLocalRecordSource(receipt.unitPath, 64 * 1024, true)?.toString();
  if (source === undefined || sourceDigest(source) !== receipt.unitSha256) throw new Error("its unit file was edited");
  return source;
}

function nodeDigest(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

async function probeNode(node: string, command: ReturnType<typeof nodeCommand>, pid: number, version: string): Promise<void> {
  const environment = readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").filter(item => item.includes("="));
  const env = Object.fromEntries(environment.map(item => [item.slice(0, item.indexOf("=")), item.slice(item.indexOf("=") + 1)]));
  for (const key of ["NOTIFY_SOCKET", "INVOCATION_ID", "LISTEN_PID", "LISTEN_FDS", "LISTEN_FDNAMES", "WATCHDOG_PID", "WATCHDOG_USEC"]) delete env[key];
  env.COTAL_SKIP_CONNECTOR_SEED = "1";
  const { stdout } = await execute(node, [command.flag, command.entry, "--version"], { env, cwd: `/proc/${pid}/cwd`, timeout: 45_000, killSignal: "SIGKILL", maxBuffer: 64 * 1024 });
  if (stdout.split(/\r?\n/, 1)[0] !== `cotal-ai ${version}`) throw new Error("the private Node did not start the expected Cotal version");
}

export async function migrateLinuxServiceNode(version: string, admitted: boolean, report: (text: string) => void): Promise<void> {
  if (process.platform !== "linux") return;
  try {
    const paths = daemonPaths();
    const receipt = readReceipt(paths);
    if (!receipt || receipt.unit !== "cotal-daemon.service" || receipt.daemonHome !== undefined || (receipt.mechanism ?? "systemd-user") !== "systemd-user") return;
    const lock = acquireLock(join(paths.state, "service-repair.lock"), { waitMs: 0 });
    try { await migrate(paths, version, admitted, report); }
    finally { lock.release(); }
  } catch (error) {
    report(error instanceof CommandFailure && error.code === "CONFLICT" ? "Cotal could not verify the background service definition or its overrides."
      : "Cotal could not complete the background service’s Node change. Run Cotal Repair if the service does not start.");
  }
}

async function migrate(paths: DaemonPaths, version: string, admitted: boolean, report: (text: string) => void): Promise<void> {
  const saved = readReceipt(paths);
  if (!saved) return;
  if (saved.unitPath !== join(systemdUserUnitDirectory(daemonUserServiceEnv()), saved.unit)) return;
  const raw = readLocalRecordSource(saved.unitPath, 64 * 1024, true)?.toString();
  if (raw === undefined || sourceDigest(raw) !== saved.unitSha256) { report(`${unchanged}: its unit file was edited.`); return; }
  if (!admitted) return;
  const { receipt } = recordedUnit(paths, undefined);
  const source = verifiedSource(receipt);
  const command = nodeCommand(source);
  if (isLinuxServiceNode(paths.state, command.node)) return;
  const pending = migrationRecord(paths);
  if (pending && pending.receipt.installedAt === receipt.installedAt && (pending.previousSource !== source || JSON.stringify(pending.receipt) !== JSON.stringify(receipt))) return;
  const native = observeSystemdRepairUnit(nativeRun, receipt, source);
  const life = readLifetimeRecord(paths.lock);
  const reply = await queryDaemon({ paths });
  if (!life?.start || life.pid !== native.pid || !reply.ok || reply.result.pid !== life.pid || reply.result.hostedHandoff !== true || processBirth(life.pid) !== life.start) return;
  if (!lstatSync(command.node).isFile()) return;
  const node = linuxServiceNodePath(paths.state);
  const expected = basename(node, "-node");
  if (nodeDigest(command.node) !== expected || nodeDigest(`/proc/${life.pid}/exe`) !== expected) return;
  if (node.includes("$")) return;
  retainLinuxServiceNode(paths.state, node);
  try { await probeNode(node, command, life.pid, version); }
  catch { report(`${unchanged}: the private Node did not start the expected Cotal version.`); return; }
  verifyLinuxServiceNode(paths.state, node);
  if (processBirth(life.pid) !== life.start || JSON.stringify(native) !== JSON.stringify(observeSystemdRepairUnit(nativeRun, receipt, verifiedSource(receipt))) || nodeDigest(command.node) !== expected) return;
  const nextSource = replaceNode(source, node);
  writeSecretFileAtomic(migrationFile(paths.state), `${JSON.stringify({ receipt, previousSource: source, nextSource })}\n`);
  publishSourceEdit(paths, receipt, source, nextSource, daemonUserServiceEnv());
  const next = { ...receipt, unitSha256: sourceDigest(nextSource) };
  try {
    const loaded = observeSystemdRepairUnit(nativeRun, next, verifiedSource(next), undefined, "lifetime");
    if (loaded.pid !== life.pid || loaded.invocation !== native.invocation || loaded.enabled !== native.enabled || processBirth(life.pid) !== life.start)
      throw new Error("the background service changed while its start command was reloaded");
  } catch {
    if (JSON.stringify(readReceipt(paths)) === JSON.stringify(next) && verifiedSource(next) === nextSource && nodeDigest(command.node) === expected) {
      publishSourceEdit(paths, next, nextSource, source, daemonUserServiceEnv());
      rmSync(migrationFile(paths.state));
      report(`${unchanged}: systemd did not confirm the new start command, so Cotal restored the previous one.`);
      return;
    }
    report("Systemd did not confirm the background service’s new start command. Run Cotal Repair to check the recorded change.");
    return;
  }
  report("The background service will use its private Node the next time it starts. Cotal did not restart it.");
}

export function serviceNodeRollback(paths: DaemonPaths, home?: string, expected?: string): string | undefined {
  if (process.platform !== "linux") return;
  let lock: ReturnType<typeof acquireLock> | undefined;
  try {
    if (expected !== undefined) lock = acquireLock(join(paths.state, "service-repair.lock"), { waitMs: 0 });
    const record = migrationRecord(paths);
    if (!record) return;
    const { receipt } = recordedUnit(paths, home);
    const source = verifiedSource(receipt);
    assertServiceRepairPair(record, receipt, source);
    if (source !== record.nextSource) return;
    const node = nodeCommand(source, home).node;
    const native = observeSystemdRepairUnit(nativeRun, receipt, source, undefined, "lifetime");
    if (!native.settled) return;
    let verified = false;
    try { verifyLinuxServiceNode(paths.state, node); verified = true; }
    catch { /* The recorded private executable is unavailable or unverified. */ }
    if (verified && nativeRun("systemctl", ["--user", "show", receipt.unit, "--property=ActiveState", "--value"], undefined, 5000).stdout.trim() !== "failed") return;
    const previous = nodeCommand(record.previousSource, home).node;
    if (!statSync(previous).isFile() || nodeDigest(previous) !== basename(node, "-node")) return;
    accessSync(previous, constants.X_OK);
    const digest = sourceDigest(JSON.stringify(record));
    if (expected !== undefined) {
      if (expected !== digest) return;
      if (JSON.stringify(native) !== JSON.stringify(observeSystemdRepairUnit(nativeRun, receipt, verifiedSource(receipt), undefined, "lifetime"))) return;
      publishSourceEdit(paths, receipt, source, record.previousSource, daemonUserServiceEnv());
      rmSync(migrationFile(paths.state));
    }
    return digest;
  } catch { return; }
  finally { lock?.release(); }
}

export function serviceNodeDescription(paths: DaemonPaths): string | undefined {
  if (process.platform !== "linux") return;
  try {
    const receipt = readReceipt(paths);
    if (!receipt) return;
    const node = recordedSystemdArgv(verifiedSource(receipt))[0]!;
    return isLinuxServiceNode(paths.state, node) ? "The background service starts with its private copy of Node.js." : "The background service starts with the Node.js executable recorded at installation.";
  } catch { return; }
}
