/** What released 0.192.0 code does beside a "paused" recovery record that carries `retainedPending` (the
 *  proposed S3 state), on a single-process service. Three cells, each from a plain npm install of 0.192.0
 *  with a daemon-hosted Manager and two agents:
 *
 *  T, the pre-armed timer: a stand-in updater holds the update closure and writes a replacing record; the
 *  service restarts while it lives, so 0.192.0 arms its observed-updater timer; the record becomes S3 (the
 *  cut) and the stand-in is killed (owner death), which fires the timer.
 *  F, a start under the finisher: the S3 record's owner is dead and a stand-in finisher holds the closure
 *  for HOLD_MS while the service restarts.
 *  P, a released plain update: `cotal update` from 0.192.0 on a valid S3 record whose owner is dead.
 *
 *  Each cell prints what it saw as named facts and fails only when the rig could not set its case up. The
 *  record names a target that is not installed: the rig shows what old code does with the record, not an
 *  update. Test-only. */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { processBirth } from "../../daemon/lifetime.js";
import { check, startRig, type Cell, type Rig } from "./old-release-update.js";

export const SOURCE = "0.192.0";
/** A version the record names as installed. It is never installed: the cells read old code's reaction. */
const TARGET = "0.204.0";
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

async function daemonStatus(rig: Rig): Promise<any> {
  const reply = await rig.cotal("daemon status", ["daemon", "status", "--json"], { timeout: 60_000 });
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

async function baseline(rig: Rig, label: string): Promise<Baseline> {
  const status = await daemonStatus(rig);
  const row = ((status?.managers ?? []) as Array<Record<string, any>>).find(m => m.space === rig.space);
  const birth = row?.pid ? processBirth(row.pid) : undefined;
  const seats = await rig.seats(`agents before ${label} takes the closure`);
  const base: Baseline = {
    manager: row?.pid && row.instanceId && birth ? { instanceId: row.instanceId, pid: row.pid, birth } : null,
    agents: seats.filter(seat => seat.pid && seat.start).map(seat => ({ name: seat.name, pid: seat.pid!, birth: seat.start! })),
  };
  console.log(`  fact ${label} baseline: ${JSON.stringify(base)}`);
  check(`${label}: rig: the Manager and both agents are read before the closure is taken`, base.manager !== null && base.agents.length === 2, base);
  return base;
}

const alive = (pid: number, birth: string) => processBirth(pid) === birth;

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
async function s3Record(rig: Rig, owner: Owner, snapshot: string, extra: Record<string, unknown> = {}, base?: Baseline) {
  const status = await daemonStatus(rig);
  const row = base?.manager ? { pid: base.manager.pid, instanceId: base.manager.instanceId } : ((status?.managers ?? []) as Array<Record<string, any>>).find(m => m.space === rig.space);
  const occurrence = { owner: { pid: status?.pid ?? 0, birth: status?.pid ? processBirth(status.pid) ?? "" : "" } };
  return {
    previous: SOURCE, target: TARGET, installed: TARGET, phase: "paused", reason: "the retained Managers settled on local proof only; reconciliation pending",
    owner, snapshot,
    retainedPending: {
      id: randomBytes(16).toString("hex"), transaction: owner.nonce, installation: join(rig.prefix, "lib/node_modules/cotal-ai"), target: TARGET,
      cut: { version: TARGET, attempt: randomUUID(), cutAt: Date.now(), managers: row?.pid ? [{ space: rig.space, instanceId: row.instanceId, pid: row.pid, birth: processBirth(row.pid) ?? "" }] : [], occurrence },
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
        restartService();
        const next = await nextDaemon(rig, before.pid, 120_000);
        check(`${label}: rig: the service restarted while the updater held the closure`, next !== undefined, null);
        if (!next) { await facts(rig, label, "no service after the restart", snapshot, base); serviceLog(label); return; }
        await facts(rig, label, "armed, before the cut", snapshot, base);
        await updater.ask("write", await s3Record(rig, owner, snapshot, {}, base));
        await facts(rig, label, "after the cut", snapshot, base);
        await updater.kill();
        for (const seconds of [2, 5, 15]) {
          await delay(seconds === 2 ? 2000 : seconds === 5 ? 3000 : 10_000);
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
        const held = Date.now();
        restartService();
        const during = await nextDaemon(rig, before.pid, HOLD_MS - 5000);
        console.log(`  fact ${label} start while held: ${JSON.stringify(during ? { answeredAfterMs: during.elapsedMs } : { answered: false, withinMs: HOLD_MS - 5000 })}`);
        await delay(Math.max(0, HOLD_MS - (Date.now() - held)));
        await finisher.ask("release");
        const after = during ?? await nextDaemon(rig, before.pid, 120_000);
        console.log(`  fact ${label} start after release: ${JSON.stringify(after ? { answeredAfterMs: Date.now() - held } : { answered: false })}`);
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

export function plainUpdateCell(): Cell {
  const label = "P";
  return {
    name: `${label}: a released ${SOURCE} \`cotal update\` on a valid S3 record`, skip,
    async run() {
      const rig = await startRig({ source: SOURCE, shape: "npm", label: "s3-plain" });
      let snapshot: string | undefined;
      try {
        const base = await baseline(rig, label);
        const left = await deadOwnerS3(rig);
        snapshot = left.snapshot;
        await facts(rig, label, "before the plain update", snapshot, base);
        const update = await rig.cotal("cotal update", ["update"], { timeout: 600_000, answer: { when: "[y/N]", with: "n\n", afterMs: 0 } });
        const text = update.stdout + update.stderr;
        console.log(`  fact ${label} plain update: ${JSON.stringify({ exit: update.exit, elapsedMs: update.elapsedMs, prompted: text.includes("[y/N]") })}`);
        for (const line of text.split(/\r?\n/).filter(line => line.trim() && !LOG_SECRET.test(line)).slice(-30)) console.log(`    ${line.slice(0, 400)}`);
        await facts(rig, label, "after the plain update", snapshot, base);
        serviceLog(label);
      } finally {
        clearRig(snapshot);
        await rig.close();
      }
    },
  };
}
