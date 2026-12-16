/**
 * A recovery does not take over the transaction record while a child of the dead updater is still writing.
 *
 * An update's reconcile child holds the seed's reconcile lock and the extension writer while it writes. If the updater dies and
 * leaves its record, the interrupted update recovery restores the previous release. That recovery rewrites the record, naming
 * itself as the owner and the phase as restoring (update.ts, recoverUnderClosure), and only after that takes the seed and writer
 * locks inside `snapshotUpdateClosure` and `restore()`. So for as long as the child lives, the record names a new owner that has
 * not yet been able to write anything, and a child that is still running is no longer the owner's child.
 *
 * Every claim here is the real function, made by a real child process of its own, in a scratch Cotal home and a scratch npm
 * folder. The old child is a process that takes the seed reconcile lock and the extension writer the way the reconcile does,
 * says so, and stays alive. The updater's record is written by another process that takes the closure, names itself as owner and
 * is killed, as `update-lock-order.smoke.ts` does. The recovery is the real `recoverInterruptedUpdate` in its own process
 * (`_update-stale-child-recovery.ts`), with only the package manager and the network replaced. The suite then reads the record.
 *
 * Cells:
 *  C0  control: the old child holds both locks and the record names the dead updater as its owner before the recovery starts;
 *  C1  control: the recovery is still running, waiting on the child's locks, when the record is read (it did not end first);
 *  D3  RED: while the old child is alive and holds both locks, the record's owner is still the dead updater's and its phase
 *      is the one it was written with. Today the recovery has already written its own owner and the phase `restoring`.
 *  S   RED: a second command, which is the closure claim every command ends in (`claimUpdateClosureAccess`), made by a process of
 *      its own while the recovery still waits on the old child, is neither refused nor granted at once. Then the suite ends the old
 *      child it started, by its recorded process only, and the recovery finishes, and the second command's claim is granted. Today
 *      the record already names the recovery with the phase `restoring`, so a claim behind it is refused after about two seconds.
 *      The last part (the recovery recovering) rests on the package manager and archive check being faked well enough for the
 *      recovery to end; if it ends `failed` the cell fails for that reason and the COUNT line says so.
 *  F   CONTROL, green on main and with the fix: a recovery whose snapshot folder cannot be used (the config folder is writable by
 *      every account) fails for a reason that is not a wait, and the record is paused with the restore failure as its reason. The
 *      fix takes the connector locks before the record is rewritten, and must still leave that failure to the paused write.
 * A cell whose children did not reach their first state is NOT REACHED, counts as neither passed nor failed, and makes the
 * suite exit 1. Every printed line is a fixed label or a count: nothing a child printed beyond its own fixed words, no path.
 *
 * The wait of the restore for the child's writer (30 seconds, hard-coded in the product) is not exercised here.
 *
 * Needs the workspace package built. Run: tsx bin/smoke/update-stale-child.smoke.ts
 */
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { emitSentinel, skipSuite } from "@cotal-ai/smoke-kit";

if (process.platform !== "linux" && process.platform !== "darwin") skipSuite("the update locks are taken on Linux and macOS here");

const WORKSPACE = new URL("../../packages/workspace/dist/index.js", import.meta.url).href;
if (!existsSync(fileURLToPath(WORKSPACE))) {
  console.log("  ✗ FAIL: the workspace package is not built");
  process.exit(1);
}

const EXPECTED_CELLS = 5;
const SETUP_MS = 20_000;
/** How long a second command is watched while the recovery waits: longer than the two seconds after which a claim behind a restoring record is refused. */
const SECOND_WINDOW_MS = 5_000;
const RECOVERY_END_MS = 60_000;
const SECOND_END_MS = 20_000;
/** How long the recovery has, once it has started, to reach the point where it waits on the old child's locks. */
const RECOVERY_HEAD_START_MS = 3_000;
let passed = 0, failed = 0, unreached = 0;
const cell = (name: string, ok: boolean): void => {
  if (ok) { passed++; console.log(`  ✓ ${name}`); } else { failed++; console.log(`  ✗ FAIL: ${name}`); }
};
const notReached = (name: string, why: string): void => { unreached++; console.log(`  NOT REACHED ${name}: ${why}`); };
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
const until = async (read: () => boolean, ms: number): Promise<boolean> => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (read()) return true;
  return read();
};

/** `record` takes the closure, writes a recovery record naming itself the owner of a replacement in progress, says ready and waits
 *  to be killed. `child` takes the seed reconcile lock and the extension writer the way the reconcile does, says ready and stays. */
const CHILD = `
import { acquireLock, claimUpdateClosureAccess, updateClosureOwner, writeUpdateRecovery } from ${JSON.stringify(WORKSPACE)};
import { join } from "node:path";
const [kind] = process.argv.slice(1);
const say = (line) => process.stdout.write(line + "\\n");
const hold = () => setInterval(() => {}, 1000);
if (kind === "record") {
  claimUpdateClosureAccess(true);
  writeUpdateRecovery({ previous: "1.0.0", target: "2.0.0", installed: "1.0.0", phase: "replacing", reason: "scratch record", owner: updateClosureOwner(), snapshot: process.env.STALE_CHILD_SNAPSHOT });
  say("ready");
  hold();
} else if (kind === "second") {
  say("started");
  try { claimUpdateClosureAccess(); say("claimed"); }
  catch { say("refused"); }
  hold();
} else {
  const writer = join(process.env.STALE_CHILD_CONFIG, ".extensions.lock");
  acquireLock(join(process.env.STALE_CHILD_CONFIG, "seed", "reconcile.lock"), { label: "a connector reconcile", waitMs: 0 });
  acquireLock(writer + ".update", { label: "a cotal update extension pass", waitMs: 0 });
  acquireLock(writer, { label: "an extension mutation", waitMs: 0 });
  say("ready");
  hold();
}
`;

interface Child { readonly proc: ChildProcess; readonly lines: string[]; said(prefix: string): string | undefined }

const scratch = mkdtempSync(join(tmpdir(), "cotal-stale-child-"));
const children: Child[] = [];

const dir = scratch;
const home = join(dir, "home");
const config = join(dir, "config", "cotal");
const snapshot = join(config, ".update-snapshot-scratch");
const root = join(dir, "prefix", "lib", "node_modules");
mkdirSync(join(home, ".cotal"), { recursive: true, mode: 0o700 });
mkdirSync(join(config, "seed"), { recursive: true, mode: 0o700 });
mkdirSync(join(config, "extensions"), { recursive: true, mode: 0o700 });
mkdirSync(join(snapshot, "seed"), { recursive: true, mode: 0o700 });
mkdirSync(join(snapshot, "extensions"), { recursive: true, mode: 0o700 });
mkdirSync(root, { recursive: true });
const env: NodeJS.ProcessEnv = {
  HOME: home, COTAL_HOME: join(home, ".cotal"), XDG_CONFIG_HOME: join(dir, "config"), TMPDIR: scratch,
  STALE_CHILD_ROOT: root, STALE_CHILD_SNAPSHOT: snapshot, STALE_CHILD_CONFIG: config,
};
const recordPath = join(home, ".cotal", "update-recovery.json");
const RECOVERY_CHILD = fileURLToPath(new URL("./_update-stale-child-recovery.ts", import.meta.url));

function start(kind: "record" | "child" | "second" | "recovery"): Child {
  const argv = kind === "recovery" ? ["--import", "tsx", RECOVERY_CHILD] : ["--input-type=module", "-e", CHILD, kind];
  const proc = spawn(process.execPath, argv, { env, stdio: ["ignore", "pipe", "ignore"] });
  const lines: string[] = [];
  let buffer = "";
  proc.stdout!.setEncoding("utf8");
  proc.stdout!.on("data", (data: string) => {
    buffer += data;
    for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) { lines.push(buffer.slice(0, at)); buffer = buffer.slice(at + 1); }
  });
  const child: Child = { proc, lines, said: (prefix) => lines.find((line) => line.startsWith(prefix)) };
  children.push(child);
  return child;
}

const stop = async (child: Child): Promise<void> => {
  if (child.proc.exitCode !== null || child.proc.signalCode !== null) return;
  const gone = new Promise<void>((done) => child.proc.once("exit", () => done()));
  child.proc.kill("SIGKILL");
  await gone;
};

interface Recorded { readonly owner?: { readonly pid?: number }; readonly phase?: string; readonly reason?: string }
const readRecord = (): Recorded | undefined => { try { return JSON.parse(readFileSync(recordPath, "utf8")) as Recorded; } catch { return undefined; } };

const names = {
  c0: "the old child holds the seed lock and the writer, and the record names the dead updater as owner, before the recovery starts",
  c1: "the recovery is still running, waiting, when the record is read",
  d3: "while the old child is alive and holds both locks, the record still names the dead updater as owner and the phase it had",
  second: "a second command that arrives while the recovery waits on the old child is not refused: it waits, and completes once the child has ended and the recovery has finished",
  folder: "a recovery whose snapshot folder cannot be used ends with the record paused and the failure as its reason",
};

/** Control, with no old child: the config folder is writable by every account, which the snapshot's folder check refuses and the
 *  recovery's own choice of restore does not look at (a snapshot in the canonical config folder is accepted without that check). The
 *  recovery then fails for a reason that is not a wait, and the record is paused with the reason, as it is on main. Which account
 *  the record then names as owner is not asserted: it is the recovery's on main, where the owner is rewritten first. */
async function invalidFolderControl(): Promise<void> {
  const updater = start("record");
  const written = await until(() => updater.said("ready") !== undefined, SETUP_MS);
  await stop(updater);
  if (!written) return notReached(names.folder, "the dead updater's record was not written");
  chmodSync(config, 0o777);
  try {
    const recovery = start("recovery");
    const ended = await until(() => recovery.said("failed") !== undefined || recovery.said("recovered") !== undefined, SETUP_MS);
    await stop(recovery);
    const now = readRecord();
    const failed = recovery.said("failed") !== undefined;
    const reasoned = now?.reason?.startsWith("interrupted update restore failed") === true;
    console.log(`  COUNT invalid_folder recovery_ended=${ended ? 1 : 0} recovery_failed=${failed ? 1 : 0} record_phase=${now?.phase ?? "none"} record_reason_is_the_restore_failure=${reasoned ? 1 : 0}`);
    if (!ended) notReached(names.folder, "the recovery did not end");
    else cell(names.folder, failed && now?.phase === "paused" && reasoned);
  } finally { chmodSync(config, 0o700); }
}

let deadPid: number | undefined;
try {
  await invalidFolderControl();
  // The dead updater: it takes the closure, writes the record naming itself, and is killed. Its closure lock is then stale.
  const updater = start("record");
  const written = await until(() => updater.said("ready") !== undefined, SETUP_MS);
  deadPid = updater.proc.pid;
  await stop(updater);
  const before = written ? readRecord() : undefined;
  // The old child: it holds the seed lock and the writer, as the reconcile child of that updater does, and stays alive.
  const stale = start("child");
  const holding = await until(() => stale.said("ready") !== undefined, SETUP_MS);
  const ownerIsDead = before?.owner?.pid === deadPid, phaseIsReplacing = before?.phase === "replacing";
  const setUp = written && holding && ownerIsDead && phaseIsReplacing;
  console.log(`  COUNT setup record_written=${written ? 1 : 0} old_child_ready=${holding ? 1 : 0} record_owner_is_dead_updater=${ownerIsDead ? 1 : 0} record_phase_replacing=${phaseIsReplacing ? 1 : 0}`);
  if (!setUp) {
    notReached(names.c0, "the record or the old child was not in place");
    notReached(names.c1, "the setup did not hold");
    notReached(names.d3, "the setup did not hold");
    notReached(names.second, "the setup did not hold");
  } else {
    cell(names.c0, true);
    const recovery = start("recovery");
    const started = await until(() => recovery.said("started") !== undefined, SETUP_MS);
    if (started) await sleep(RECOVERY_HEAD_START_MS);
    const waiting = started && recovery.said("recovered") === undefined && recovery.said("failed") === undefined;
    const now = readRecord();
    const owner = now?.owner?.pid === undefined ? "none" : now.owner.pid === deadPid ? "dead-updater" : now.owner.pid === recovery.proc.pid ? "recovery" : "other";
    console.log(`  COUNT recovery_started=${started ? 1 : 0} recovery_waiting=${waiting ? 1 : 0} old_child_alive=${stale.proc.exitCode === null && stale.proc.signalCode === null ? 1 : 0} record_owner=${owner} record_phase=${now?.phase ?? "none"}`);
    if (!waiting) {
      notReached(names.c1, "the recovery ended or did not start");
      notReached(names.d3, "the recovery was not waiting");
      notReached(names.second, "the recovery was not waiting");
    } else {
      cell(names.c1, true);
      cell(names.d3, owner === "dead-updater" && now?.phase === "replacing");
      // A second command: the closure claim every command ends in, made by a process of its own while the recovery still waits.
      const second = start("second");
      const secondStarted = await until(() => second.said("started") !== undefined, SETUP_MS);
      if (secondStarted) await sleep(SECOND_WINDOW_MS);
      const refusedWhileWaiting = second.said("refused") !== undefined;
      const claimedWhileWaiting = second.said("claimed") !== undefined;
      // Only the old child this suite started is ended, by the process it recorded.
      await stop(stale);
      const ended = await until(() => recovery.said("recovered") !== undefined || recovery.said("failed") !== undefined, RECOVERY_END_MS);
      await until(() => second.said("claimed") !== undefined || second.said("refused") !== undefined, SECOND_END_MS);
      console.log(`  COUNT second_started=${secondStarted ? 1 : 0} second_refused_while_recovery_waited=${refusedWhileWaiting ? 1 : 0} second_claimed_while_recovery_waited=${claimedWhileWaiting ? 1 : 0} recovery_ended=${ended ? 1 : 0} recovery_recovered=${recovery.said("recovered") !== undefined ? 1 : 0} second_claimed_at_end=${second.said("claimed") !== undefined ? 1 : 0}`);
      if (!secondStarted) notReached(names.second, "the second command did not start");
      else cell(names.second, !refusedWhileWaiting && !claimedWhileWaiting && ended && recovery.said("recovered") !== undefined && second.said("claimed") !== undefined);
    }
  }
} catch {
  failed++;
  console.log("  ✗ FAIL: the suite could not run to its cells");
} finally {
  for (const child of children) await stop(child);
  rmSync(scratch, { recursive: true, force: true });
}

if (passed + failed + unreached !== EXPECTED_CELLS) { failed++; console.log(`  ✗ FAIL: the suite ran ${passed + failed + unreached} of its ${EXPECTED_CELLS} cells`); }
if (unreached > 0) console.log(`NOT REACHED: ${unreached} cell(s) were not put to the code, so this run proves nothing for them`);
console.log(`update-stale-child.smoke: ${passed} passed, ${failed} failed, ${unreached} not reached`);
emitSentinel({ passed, failed });
process.exit(failed > 0 || unreached > 0 ? 1 : 0);
