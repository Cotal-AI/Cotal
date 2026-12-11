/** What released code does beside a "paused" recovery record that carries `retainedPending` (the proposed S3
 *  state). Each cell starts from a plain npm install with a daemon-hosted Manager and two agents:
 *
 *  T, the pre-armed timer, on a 0.192.0 service: a stand-in updater holds the update closure and writes a
 *  replacing record; the service restarts while it lives, so 0.192.0 arms its observed-updater timer; the record
 *  becomes S3 (the cut) and the stand-in is killed (owner death), which fires the timer.
 *  F, a 0.192.0 service start while a stand-in finisher holds the closure over an S3 record whose owner is dead.
 *  P, a released plain update on a real target: 0.203.0 is installed and publishes the published 0.203.1 with its
 *  own staged-execution primitives, so the record carries a real execution journal, the transaction's snapshot and
 *  the retained decision. Then a second, older installation (0.192.0, run by its path against the same Cotal home)
 *  runs a plain `cotal update`, once with two agents running and once with none.
 *
 *  Each cell prints what it saw as named facts and fails only when the rig could not set its case up. Test-only. */
import "@cotal-ai/smoke-kit";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { processBirth } from "../../daemon/lifetime.js";
import { check, startRig, type Cell, type Rig } from "./old-release-update.js";

export const SOURCE = "0.192.0";
/** The version T and F's record names as installed. It is never installed there: those cells read old code's reaction. */
const TARGET = "0.204.0";
/** P's installation: the published release that publishes the target, and the published target itself. */
const STAGED_PREVIOUS = "0.203.0";
const STAGED_TARGET = "0.203.1";
/** The newer release a second update takes over a standing decision. */
const STAGED_NEXT = "0.203.3";
const HOLD_MS = 30_000;
const cotalHome = join(homedir(), ".cotal");
const recordFile = join(cotalHome, "update-recovery.json");

/** The stand-in updater and finisher: released 0.192.0 workspace code, driven one command per line. It
 *  takes the update closure the way that release's updater does, so the service reads a real owner. */
const HELPER = `
import { createInterface } from "node:readline";
import { chmodSync, cpSync, existsSync, mkdtempSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const ws = await import(pathToFileURL(process.argv[1]).href);
let release, owner;
const say = value => process.stdout.write(JSON.stringify(value) + "\\n");
for await (const line of createInterface({ input: process.stdin })) {
  const space = line.indexOf(" ");
  const cmd = space < 0 ? line : line.slice(0, space);
  const arg = space < 0 ? undefined : JSON.parse(line.slice(space + 1));
  try {
    if (cmd === "hold") { release = ws.claimUpdateClosureAccess(true); owner = ws.updateClosureOwner(); say({ ok: true, owner }); }
    else if (cmd === "snapshot") {
      const config = join(homedir(), ".config", "cotal");
      const path = mkdtempSync(join(config, ".update-snapshot-"));
      chmodSync(path, 0o700);
      for (const name of ["seed", "extensions"]) if (existsSync(join(config, name)))
        cpSync(join(config, name), join(path, name), { recursive: true, verbatimSymlinks: true, filter: p => !p.split(/[\\\\/]/).at(-1).startsWith("reconcile.lock") });
      say({ ok: true, path });
    }
    else if (cmd === "write") { ws.writeUpdateRecovery(arg); say({ ok: true }); }
    else if (cmd === "release") { release?.(); release = undefined; say({ ok: true }); }
    else say({ ok: false, error: "unknown command " + cmd });
  } catch (error) { say({ ok: false, error: String(error?.stack ?? error) }); }
}
`;

type Owner = { pid: number; start: string; nonce: string };
interface Helper { ask(cmd: string, arg?: unknown): Promise<any>; kill(): Promise<void> }

function startHelper(rig: Rig): Helper {
  const workspace = join(rig.prefix, "lib/node_modules/cotal-ai/node_modules/@cotal-ai/workspace/dist/index.js");
  assert(existsSync(workspace), `the installed ${SOURCE} workspace package is at ${workspace}`);
  const child = spawn(process.execPath, ["--input-type=module", "-e", HELPER, workspace], { env: rig.env });
  const pending: string[] = [];
  let waiting: ((line: string) => void) | undefined, buffer = "", stderr = "";
  child.stdout.on("data", bytes => {
    buffer += bytes;
    for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      if (waiting) { const take = waiting; waiting = undefined; take(line); } else pending.push(line);
    }
  });
  child.stderr.on("data", bytes => { stderr += bytes; });
  const closed = new Promise<void>(done => child.once("close", () => done()));
  return {
    ask: (cmd, arg) => new Promise((done, fail) => {
      const timer = setTimeout(() => fail(new Error(`the stand-in gave no answer to ${cmd}: ${stderr.slice(-800)}`)), 60_000);
      waiting = line => {
        clearTimeout(timer);
        const value = JSON.parse(line);
        if (value.ok) done(value); else fail(new Error(`the stand-in refused ${cmd}: ${value.error}`));
      };
      if (pending.length) { const take = waiting; waiting = undefined; take(pending.shift()!); }
      child.stdin.write(`${cmd}${arg === undefined ? "" : ` ${JSON.stringify(arg)}`}\n`);
    }),
    async kill() { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); await closed; },
  };
}

function jsonLine(text: string): any {
  try { return JSON.parse(text.split(/\r?\n/).find(line => line.startsWith("{")) ?? "null"); } catch { return null; }
}

function restartService(): void {
  const run = process.platform === "darwin"
    ? spawnSync("launchctl", ["kickstart", "-k", `gui/${process.getuid!()}/ai.cotal.daemon`], { encoding: "utf8" })
    : spawnSync("systemctl", ["--user", "restart", "--no-block", "cotal-daemon.service"], { encoding: "utf8" });
  assert.equal(run.status, 0, `restart the service: ${run.stderr}`);
}

async function daemonStatus(rig: Rig, timeout = 60_000): Promise<any> {
  const reply = await rig.cotal("daemon status", ["daemon", "status", "--json"], { timeout });
  return reply.exit === 0 ? jsonLine(reply.stdout)?.result : undefined;
}

/** The first answer from a service process other than `previous`, or undefined after `boundMs`. */
async function nextDaemon(rig: Rig, previous: number, boundMs: number): Promise<{ pid: number; elapsedMs: number } | undefined> {
  const started = Date.now();
  while (Date.now() - started < boundMs) {
    const status = await daemonStatus(rig);
    if (typeof status?.pid === "number" && status.pid !== previous) return { pid: status.pid, elapsedMs: Date.now() - started };
    await delay(1000);
  }
  return undefined;
}

function rawRecord(): unknown {
  try { return JSON.parse(readFileSync(recordFile, "utf8")); }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : `unreadable: ${(error as Error).message}`; }
}

/** The Manager and agent processes as they were before the cell touched the closure. A 0.192.0 service that
 *  starts beside a record that is not verified refuses to launch its Manager, and `ps` then has nothing to
 *  answer, so each fact also reads these processes directly by pid and start time. */
type Baseline = { manager: { instanceId: string; pid: number; birth: string } | null; agents: Array<{ name: string; pid: number; birth: string }> };

async function baseline(rig: Rig, label: string, agents = 2): Promise<Baseline> {
  const status = await daemonStatus(rig);
  const row = ((status?.managers ?? []) as Array<Record<string, any>>).find(m => m.space === rig.space);
  const birth = row?.pid ? processBirth(row.pid) : undefined;
  const seats = await rig.seats(`agents before ${label} takes the closure`);
  const base: Baseline = {
    manager: row?.pid && row.instanceId && birth ? { instanceId: row.instanceId, pid: row.pid, birth } : null,
    agents: seats.filter(seat => seat.pid && seat.start).map(seat => ({ name: seat.name, pid: seat.pid!, birth: seat.start! })),
  };
  console.log(`  fact ${label} baseline: ${JSON.stringify(base)}`);
  check(`${label}: rig: the Manager and its ${agents} agent(s) are read before the closure is taken`, base.manager !== null && base.agents.length === agents && seats.length === agents, base);
  return base;
}

const alive = (pid: number, birth: string) => processBirth(pid) === birth;

/** How many times the native service manager has restarted the service: systemd's NRestarts, launchd's runs. */
function nativeRestarts(): number | string {
  const run = process.platform === "darwin"
    ? spawnSync("launchctl", ["print", `gui/${process.getuid!()}/ai.cotal.daemon`], { encoding: "utf8" })
    : spawnSync("systemctl", ["--user", "show", "-p", "NRestarts", "--value", "cotal-daemon.service"], { encoding: "utf8" });
  if (run.status !== 0) return `unread: ${run.stderr.trim().slice(0, 120)}`;
  const value = process.platform === "darwin" ? /^\s*runs = (\d+)$/m.exec(run.stdout)?.[1] : run.stdout.trim();
  return value !== undefined && /^\d+$/.test(value) ? Number(value) : `unread: ${run.stdout.slice(0, 120)}`;
}

/** A harmless read during a window: whether the baseline processes are alive, and whether the service answered a
 *  status read within five seconds and with which Manager row. */
async function continuity(rig: Rig, base: Baseline): Promise<Record<string, unknown>> {
  const started = Date.now();
  const status = await daemonStatus(rig, 5000);
  const row = ((status?.managers ?? []) as Array<Record<string, any>>).find(m => m.space === rig.space);
  return {
    at: new Date().toISOString(), serviceAnswered: status !== undefined, answerMs: Date.now() - started, servicePid: status?.pid ?? null, managerState: row?.state ?? null,
    prepared: status?.update?.restartEvidence?.prepared ?? null,
    managerAlive: base.manager ? alive(base.manager.pid, base.manager.birth) : null, agentsAlive: base.agents.filter(agent => alive(agent.pid, agent.birth)).length,
  };
}

/** One named fact line: the record, the snapshot, the service, the Manager and its agents. */
async function facts(rig: Rig, label: string, stage: string, snapshot: string | undefined, base?: Baseline): Promise<void> {
  const record = rawRecord() as Record<string, any> | string | null;
  const status = await daemonStatus(rig);
  const row = ((status?.managers ?? []) as Array<Record<string, any>>).find(m => m.space === rig.space);
  let agents: unknown;
  try { const seats = await rig.seats(`agents ${stage}`); agents = { count: seats.length, same: rig.sameAgents(seats) }; }
  catch (error) { agents = `unread: ${(error as Error).message.split("\n")[0]!.slice(0, 200)}`; }
  const version = await rig.cotal("version", ["--version"]);
  const fact = {
    record: record && typeof record === "object" ? {
      phase: record.phase ?? null, installed: record.installed ?? null, ownerPid: record.owner?.pid ?? null,
      retainedPending: record.retainedPending !== undefined, snapshotNamed: record.snapshot === snapshot, reason: String(record.reason ?? "").slice(0, 200),
    } : record,
    snapshotExists: snapshot ? existsSync(snapshot) : null,
    service: status ? { pid: status.pid, version: status.version, generation: status.generation ?? null } : null,
    manager: row ? {
      instanceId: row.instanceId ?? null, pid: row.pid ?? null, birth: row.pid ? processBirth(row.pid) ?? null : null, state: row.state ?? null,
      reason: String(row.reason ?? "").slice(0, 200), generationPending: /generation transition is pending/.test(String(row.reason ?? "")),
    } : null,
    fenced: status?.update?.restartEvidence ?? null,
    agents,
    processes: base ? {
      manager: base.manager ? { pid: base.manager.pid, alive: alive(base.manager.pid, base.manager.birth), servedNow: row?.pid === base.manager.pid } : null,
      agents: base.agents.map(agent => ({ name: agent.name, pid: agent.pid, alive: alive(agent.pid, agent.birth) })),
    } : null,
    installedCli: version.stdout.split(/\r?\n/)[0] ?? null,
    nativeRestarts: nativeRestarts(),
  };
  console.log(`  fact ${label} ${stage}: ${JSON.stringify(fact)}`);
}

const LOG_MATCH = /update|recovery|paused|updater|restor|generation|snapshot/i;
const LOG_SECRET = /token|bearer|authorization|secret|key=/i;

/** The service log lines about update recovery. The log is public on a hosted runner, so only matching lines
 *  are printed and any line that looks like a credential is dropped. */
function serviceLog(label: string): void {
  const file = join(cotalHome, "daemon", "daemon.log");
  let lines: string[] = [];
  try { lines = readFileSync(file, "utf8").split(/\r?\n/); }
  catch (error) { console.log(`  fact ${label} service log: unreadable (${(error as NodeJS.ErrnoException).code ?? "error"})`); return; }
  const kept = lines.filter(line => LOG_MATCH.test(line) && !LOG_SECRET.test(line)).slice(-40);
  console.log(`  fact ${label} service log: ${kept.length} matching line(s)`);
  for (const line of kept) console.log(`    ${line.slice(0, 400)}`);
}

/** The S3 record: paused, the target installed, the transaction's snapshot, and the retained decision. */
async function s3Record(rig: Rig, owner: Owner, snapshot: string, extra: Record<string, unknown> = {}, base?: Baseline,
  versions: { previous: string; target: string } = { previous: SOURCE, target: TARGET }) {
  const { previous, target } = versions;
  const status = await daemonStatus(rig);
  const row = base?.manager ? { pid: base.manager.pid, instanceId: base.manager.instanceId } : ((status?.managers ?? []) as Array<Record<string, any>>).find(m => m.space === rig.space);
  const occurrence = { owner: { pid: status?.pid ?? 0, birth: status?.pid ? processBirth(status.pid) ?? "" : "" } };
  return {
    previous, target, installed: target, phase: "paused", reason: "the retained Managers settled on local proof only; reconciliation pending",
    owner, snapshot,
    retainedPending: {
      id: randomBytes(16).toString("hex"), transaction: owner.nonce, installation: join(rig.prefix, "lib/node_modules/cotal-ai"), target,
      line: `Cotal ${target} is installed and its service is running.${row?.instanceId ? ` Manager ${row.instanceId} is running locally. Its mesh status could not be verified.` : ""}`,
      cut: { version: target, attempt: randomUUID(), cutAt: Date.now(), managers: row?.pid ? [{ space: rig.space, instanceId: row.instanceId, pid: row.pid, birth: processBirth(row.pid) ?? "" }] : [], occurrence },
      pin: occurrence, ...extra,
    },
  };
}

/** A record and snapshot left by a transaction whose owner has exited: the stand-in writes them under the
 *  closure, releases it and exits. */
async function deadOwnerS3(rig: Rig): Promise<{ owner: Owner; snapshot: string }> {
  const writer = startHelper(rig);
  try {
    const { owner } = await writer.ask("hold");
    const { path } = await writer.ask("snapshot");
    await writer.ask("write", { previous: SOURCE, target: TARGET, installed: SOURCE, phase: "replacing", reason: "global replacement in progress", owner, snapshot: path });
    await writer.ask("write", await s3Record(rig, owner, path));
    await writer.ask("release");
    await writer.kill();
    return { owner, snapshot: path };
  } finally { await writer.kill(); }
}

/** Leave nothing behind for the rig's uninstall: no record, no snapshot. */
function clearRig(snapshot: string | undefined): void {
  try { writeFileSync(recordFile, "null\n", { mode: 0o600 }); } catch { /* the home is removed next */ }
  if (snapshot) rmSync(snapshot, { recursive: true, force: true });
}

const skip = process.platform === "win32" ? "S3 is for single-process launchd and systemd services" : undefined;

export function preArmedTimerCell(): Cell {
  const label = "T";
  return {
    name: `${label}: a ${SOURCE} service that started while an updater lived, across the cut and the updater's death`, skip,
    async run() {
      const rig = await startRig({ source: SOURCE, shape: "npm", label: "s3-timer" });
      let snapshot: string | undefined;
      const updater = startHelper(rig);
      try {
        const base = await baseline(rig, label);
        const { owner } = await updater.ask("hold") as { owner: Owner };
        snapshot = (await updater.ask("snapshot")).path as string;
        await updater.ask("write", { previous: SOURCE, target: TARGET, installed: SOURCE, phase: "replacing", reason: "global replacement in progress", owner, snapshot });
        const before = await daemonStatus(rig);
        check(`${label}: rig: the service answers before the restart`, typeof before?.pid === "number", before ?? null);
        if (typeof before?.pid !== "number") return;
        const restartsBefore = nativeRestarts();
        restartService();
        const next = await nextDaemon(rig, before.pid, 120_000);
        console.log(`  fact ${label} restart: ${JSON.stringify({ readyAfterMs: next?.elapsedMs ?? null, nativeRestarts: { before: restartsBefore, after: nativeRestarts() } })}`);
        check(`${label}: rig: the service restarted while the updater held the closure`, next !== undefined, null);
        if (!next) { await facts(rig, label, "no service after the restart", snapshot, base); serviceLog(label); return; }
        await facts(rig, label, "armed, before the cut", snapshot, base);
        await updater.ask("write", await s3Record(rig, owner, snapshot, {}, base));
        await facts(rig, label, "after the cut", snapshot, base);
        await updater.kill();
        // Back-to-back reads right after the owner died, so a prepare and abort of the restart fence shows.
        const died = Date.now();
        while (Date.now() - died < 8000) console.log(`  fact ${label} window ${Date.now() - died} ms after the owner died: ${JSON.stringify(await continuity(rig, base))}`);
        for (const seconds of [2, 5, 15]) {
          await delay(seconds === 2 ? 2000 : seconds === 5 ? 3000 : 10_000);
          console.log(`  fact ${label} continuity ${seconds} s after the owner died: ${JSON.stringify(await continuity(rig, base))}`);
          await facts(rig, label, `${seconds} s after the owner died`, snapshot, base);
        }
        serviceLog(label);
      } finally {
        await updater.kill();
        clearRig(snapshot);
        await rig.close();
      }
    },
  };
}

export function startUnderFinisherCell(): Cell {
  const label = "F";
  return {
    name: `${label}: a ${SOURCE} service starting while a finisher holds the closure over an S3 record`, skip,
    async run() {
      const rig = await startRig({ source: SOURCE, shape: "npm", label: "s3-finisher" });
      let snapshot: string | undefined;
      const finisher = startHelper(rig);
      try {
        const base = await baseline(rig, label);
        const left = await deadOwnerS3(rig);
        snapshot = left.snapshot;
        await facts(rig, label, "S3 with its owner gone", snapshot, base);
        const { owner } = await finisher.ask("hold") as { owner: Owner };
        // The finisher names itself in the marker only; the record keeps the transaction's owner.
        await finisher.ask("write", await s3Record(rig, left.owner, snapshot, { finisher: owner }));
        const before = await daemonStatus(rig);
        check(`${label}: rig: the service answers before the restart`, typeof before?.pid === "number", before ?? null);
        if (typeof before?.pid !== "number") return;
        const restartsBefore = nativeRestarts();
        const held = Date.now();
        restartService();
        const during = await nextDaemon(rig, before.pid, HOLD_MS - 5000);
        console.log(`  fact ${label} start while held: ${JSON.stringify(during ? { answeredAfterMs: during.elapsedMs } : { answered: false, withinMs: HOLD_MS - 5000 })}`);
        while (Date.now() - held < HOLD_MS) console.log(`  fact ${label} during the hold: ${JSON.stringify(await continuity(rig, base))}`);
        await finisher.ask("release");
        const released = Date.now();
        const after = during ?? await nextDaemon(rig, before.pid, 120_000);
        console.log(`  fact ${label} start after release: ${JSON.stringify(after ? { lockWaitMs: released - held, readyAfterReleaseMs: Date.now() - released, readyAfterRestartMs: Date.now() - held } : { answered: false })}`);
        console.log(`  fact ${label} native restarts: ${JSON.stringify({ before: restartsBefore, after: nativeRestarts() })}`);
        await facts(rig, label, "after the finisher released", snapshot, base);
        serviceLog(label);
      } finally {
        await finisher.kill();
        clearRig(snapshot);
        await rig.close();
      }
    },
  };
}

/** The stand-in for a published update's transaction, run with the installed 0.203.0's own staged-execution
 *  primitives: it stages and retains the published 0.203.1, journals and publishes it under the update closure,
 *  and leaves the record this change writes when the retained Managers settle on local proof only. */
const STAGED_HELPER = `
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const installed = process.argv[1];
const [prefix, target, s3] = JSON.parse(process.env.COTAL_RIG_STAGE);
const load = path => import(pathToFileURL(join(installed, path)).href);
const ws = await load("node_modules/@cotal-ai/workspace/dist/index.js");
const store = await load("dist/execution-store.js");
const transaction = await load("dist/execution-transaction.js");
const staging = transaction.executionStagingPrefix(installed);
let generation;
try {
  const npm = spawnSync("npm", ["install", "-g", "--prefix", staging, "cotal-ai@" + target, "--ignore-scripts", "--no-audit", "--no-fund"], { encoding: "utf8" });
  if (npm.status !== 0) throw new Error("staging the target failed: " + (npm.stderr || npm.stdout).slice(-800));
  generation = store.retainExecutionGeneration(installed, join(staging, "lib/node_modules/cotal-ai"));
} finally { rmSync(staging, { recursive: true, force: true }); }
const release = ws.claimUpdateClosureAccess(true);
const owner = ws.updateClosureOwner();
const config = join(homedir(), ".config", "cotal");
const snapshot = mkdtempSync(join(config, ".update-snapshot-"));
chmodSync(snapshot, 0o700);
for (const name of ["seed", "extensions"]) if (existsSync(join(config, name)))
  cpSync(join(config, name), join(snapshot, name), { recursive: true, verbatimSymlinks: true, filter: p => !p.split(/[\\\\/]/).at(-1).startsWith("reconcile.lock") });
const journal = transaction.journalExecutionTransaction(installed, generation, join(prefix, "bin", "cotal"));
const previous = JSON.parse(readFileSync(join(installed, "package.json"), "utf8")).version;
ws.writeUpdateRecovery({ previous, target, installed: previous, phase: "replacing", reason: "global replacement in progress", owner, snapshot, execution: journal });
transaction.publishExecutionTransaction(installed, journal);
// Without a decision the stand-in leaves the ordinary record of a transaction that published and then exited.
if (s3) ws.writeUpdateRecovery({ ...s3, previous, target, installed: target, owner, snapshot, execution: journal,
  retainedPending: { ...s3.retainedPending, transaction: owner.nonce } });
else ws.writeUpdateRecovery({ previous, target, installed: target, phase: "replacing", reason: "global replacement in progress", owner, snapshot, execution: journal });
release();
process.stdout.write(JSON.stringify({ owner, snapshot, journal, generation }) + "\\n");
`;

/** The installed package, the selection the bootstrap reads and the version the installed CLI reports. */
function installedIdentity(prefix: string, cli: string, env: NodeJS.ProcessEnv): Record<string, unknown> {
  const root = join(prefix, "lib/node_modules/cotal-ai");
  const store = join(prefix, "lib/.cotal-generations");
  const descriptor = existsSync(root) ? join(store, `.active-${createHash("sha256").update(realpathSync.native(root)).digest("hex")}.json`) : undefined;
  let selected: unknown = null;
  try { if (descriptor && existsSync(descriptor)) { const value = JSON.parse(readFileSync(descriptor, "utf8")); selected = { generation: value.generation ?? null, binding: value.binding?.version ?? null }; } }
  catch (error) { selected = `unreadable: ${(error as Error).message}`; }
  const version = spawnSync(cli, ["--version"], { env, encoding: "utf8", timeout: 120_000 });
  return {
    package: existsSync(root) ? JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version : null,
    selected, cli: version.stdout.split(/\r?\n/)[0] ?? null,
  };
}

/** P on a real target: 0.203.0 publishes the published 0.203.1 and leaves the paused retained decision; then a
 *  second, older installation (0.192.0, by its path, on the same Cotal home) runs a plain `cotal update`. */
export function plainUpdateCell(agents: 2 | 0): Cell {
  const label = agents ? "P occupied" : "P empty";
  return {
    name: `${label}: an older installation's plain \`cotal update\` on the record a published ${STAGED_PREVIOUS} -> ${STAGED_TARGET} update leaves, with ${agents} agent(s) running`, skip,
    async run() {
      const rig = await startRig({ source: STAGED_PREVIOUS, shape: "npm", label: agents ? "s3-plain-a" : "s3-plain-e" });
      let snapshot: string | undefined;
      try {
        if (!agents) for (const name of ["research", "research_2"]) {
          const stopped = await rig.cotal(`stop ${name}`, ["stop", name, "--on", rig.manager, "--space", rig.space]);
          check(`${label}: rig: ${name} stopped`, stopped.exit === 0, stopped.stdout + stopped.stderr);
        }
        const base = await baseline(rig, label, agents);
        const cli = join(rig.prefix, "bin/cotal");
        const older = join(rig.root, "older");
        const olderEnv = { ...rig.env, npm_config_prefix: older, PATH: [join(older, "bin"), rig.env.PATH].join(delimiter) };
        const install = spawnSync("npm", ["install", "-g", "--prefix", older, `cotal-ai@${SOURCE}`, "--no-audit", "--no-fund"], { env: olderEnv, encoding: "utf8", timeout: 600_000 });
        check(`${label}: rig: ${SOURCE} installed as a second installation`, install.status === 0, (install.stderr || install.stdout).slice(-800));
        if (install.status !== 0) return;
        console.log(`  fact ${label} installed before the update: ${JSON.stringify({ current: installedIdentity(rig.prefix, cli, rig.env), older: installedIdentity(older, join(older, "bin/cotal"), olderEnv) })}`);
        const s3 = await s3Record(rig, { pid: 0, start: "", nonce: "" }, "", {}, base, { previous: STAGED_PREVIOUS, target: STAGED_TARGET });
        const installedRoot = realpathSync.native(join(rig.prefix, "lib/node_modules/cotal-ai"));
        const staged = spawnSync(process.execPath, ["--input-type=module", "-e", STAGED_HELPER, installedRoot],
          { env: { ...rig.env, COTAL_RIG_STAGE: JSON.stringify([rig.prefix, STAGED_TARGET, s3]) }, encoding: "utf8", timeout: 600_000 });
        const left = staged.status === 0 ? jsonLine(staged.stdout) as { snapshot: string; journal: string } | null : null;
        check(`${label}: rig: the published ${STAGED_TARGET} was staged, published and left the paused record`, !!left, (staged.stderr || staged.stdout).slice(-1500));
        if (!left) return;
        snapshot = left.snapshot;
        console.log(`  fact ${label} installed after the update: ${JSON.stringify({ current: installedIdentity(rig.prefix, cli, rig.env), journal: left.journal })}`);
        await facts(rig, label, "before the older plain update", snapshot, base);
        const started = Date.now();
        const update = spawnSync(join(older, "bin/cotal"), ["update"], { cwd: rig.root, env: olderEnv, encoding: "utf8", timeout: 600_000 });
        const text = `${update.stdout}${update.stderr}`;
        console.log(`  fact ${label} older plain update: ${JSON.stringify({ exit: update.status, signal: update.signal, elapsedMs: Date.now() - started })}`);
        for (const line of text.split(/\r?\n/).filter(line => line.trim() && !LOG_SECRET.test(line)).slice(-30)) console.log(`    ${line.slice(0, 400)}`);
        console.log(`  fact ${label} installed after the older plain update: ${JSON.stringify({ current: installedIdentity(rig.prefix, cli, rig.env), older: installedIdentity(older, join(older, "bin/cotal"), olderEnv) })}`);
        await facts(rig, label, "after the older plain update", snapshot, base);
        serviceLog(label);
      } finally {
        clearRig(snapshot);
        await rig.close();
      }
    },
  };
}

/** (iv) A second update over a standing decision: Managers of 0.203.0 keep their agents; 0.203.1 is published and
 *  leaves the paused decision; then 0.203.3 is published over it and leaves the B to C record of a transaction that
 *  exited. Then an older installation (0.192.0, by its path, on the same Cotal home) runs a plain `cotal update`. */
export function chainCell(): Cell {
  const label = "C chain";
  return {
    name: `${label}: an older installation's plain \`cotal update\` on the ${STAGED_TARGET} -> ${STAGED_NEXT} record that replaced a standing decision, with ${STAGED_PREVIOUS} Managers occupied`, skip,
    async run() {
      const rig = await startRig({ source: STAGED_PREVIOUS, shape: "npm", label: "s3-chain" });
      const snapshots: string[] = [];
      try {
        const base = await baseline(rig, label);
        const cli = join(rig.prefix, "bin/cotal");
        const older = join(rig.root, "older");
        const olderEnv = { ...rig.env, npm_config_prefix: older, PATH: [join(older, "bin"), rig.env.PATH].join(delimiter) };
        const install = spawnSync("npm", ["install", "-g", "--prefix", older, `cotal-ai@${SOURCE}`, "--no-audit", "--no-fund"], { env: olderEnv, encoding: "utf8", timeout: 600_000 });
        check(`${label}: rig: ${SOURCE} installed as a second installation`, install.status === 0, (install.stderr || install.stdout).slice(-800));
        if (install.status !== 0) return;
        const installedRoot = realpathSync.native(join(rig.prefix, "lib/node_modules/cotal-ai"));
        const stage = (target: string, s3: unknown) => {
          const staged = spawnSync(process.execPath, ["--input-type=module", "-e", STAGED_HELPER, installedRoot],
            { env: { ...rig.env, COTAL_RIG_STAGE: JSON.stringify([rig.prefix, target, s3]) }, encoding: "utf8", timeout: 600_000 });
          const left = staged.status === 0 ? jsonLine(staged.stdout) as { snapshot: string; journal: string } | null : null;
          check(`${label}: rig: the published ${target} was staged and published`, !!left, (staged.stderr || staged.stdout).slice(-1500));
          if (left) snapshots.push(left.snapshot);
          return left;
        };
        const s3 = await s3Record(rig, { pid: 0, start: "", nonce: "" }, "", {}, base, { previous: STAGED_PREVIOUS, target: STAGED_TARGET });
        const first = stage(STAGED_TARGET, s3);
        if (!first) return;
        console.log(`  fact ${label} after the first update: ${JSON.stringify({ current: installedIdentity(rig.prefix, cli, rig.env), journal: first.journal })}`);
        await facts(rig, label, "with the standing decision", first.snapshot, base);
        const second = stage(STAGED_NEXT, null);
        if (!second) return;
        console.log(`  fact ${label} after the second update: ${JSON.stringify({ current: installedIdentity(rig.prefix, cli, rig.env), journal: second.journal, firstSnapshotExists: existsSync(first.snapshot) })}`);
        await facts(rig, label, "with the successor record", second.snapshot, base);
        const started = Date.now();
        const update = spawnSync(join(older, "bin/cotal"), ["update"], { cwd: rig.root, env: olderEnv, encoding: "utf8", timeout: 600_000 });
        const text = `${update.stdout}${update.stderr}`;
        console.log(`  fact ${label} older plain update: ${JSON.stringify({ exit: update.status, signal: update.signal, elapsedMs: Date.now() - started })}`);
        for (const line of text.split(/\r?\n/).filter(line => line.trim() && !LOG_SECRET.test(line)).slice(-30)) console.log(`    ${line.slice(0, 400)}`);
        console.log(`  fact ${label} after the older plain update: ${JSON.stringify({ current: installedIdentity(rig.prefix, cli, rig.env), older: installedIdentity(older, join(older, "bin/cotal"), olderEnv), snapshots: snapshots.map(path => existsSync(path)) })}`);
        await facts(rig, label, "after the older plain update", second.snapshot, base);
        serviceLog(label);
      } finally {
        for (const path of snapshots) rmSync(path, { recursive: true, force: true });
        clearRig(undefined);
        await rig.close();
      }
    },
  };
}
