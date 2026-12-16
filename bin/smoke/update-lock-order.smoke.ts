/**
 * Two updaters that take the home's closure lock and npm's global update lock in opposite orders do not
 * leave each other waiting.
 *
 * An interrupted update's recovery takes the closure lock and then the global lock, and a forward update, a
 * deferred activation and a service report take the global lock and then the closure lock. If one process
 * holds the first and waits for the second while another holds the second and waits for the first, neither
 * moves until a wait runs out: the closure lock waits 300 seconds, the global lock 600.
 *
 * Every claim here is the real function, made by a real child process of its own, in a scratch Cotal home
 * and a scratch npm folder. Each child takes its first lock, says so, and waits for the suite to release
 * both children together, so both first locks are held before either second claim starts. Then each makes
 * its second claim, and the suite reads what each said within a fixed wait.
 *
 * Four cells:
 *  - a closure then global claim, alone, holds both locks. A control, so a pair that waits is not a harness
 *    that cannot take them;
 *  - a global then closure claim, alone, holds both locks. The same control for the other order;
 *  - an update that holds the closure lock and has recorded a live restore, against one that holds the global
 *    lock, is settled within the wait, because the record names a live owner and the second claim is refused;
 *  - the update command's own interrupted update recovery, over a dead updater's record of a published update,
 *    against an updater that holds the global lock, does not leave the updater waiting on a lock the recovery
 *    holds. The recovery is the real function in its own process (`_update-lock-order-recovery.ts`), with only
 *    the package manager and the network replaced. Red today.
 * A cell whose children did not take their first locks is NOT REACHED, counts as neither passed nor failed,
 * and makes the suite exit 1. Every printed line is a fixed label, a count, or a time bucket: nothing a child
 * process printed beyond its own fixed words, and no path.
 *
 * Needs the workspace package built. Run: tsx bin/smoke/update-lock-order.smoke.ts
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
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

const EXPECTED_CELLS = 4;
/** How long the second claims are given, once both first locks are held. */
const WAIT_MS = 5_000;
const SETUP_MS = 20_000;
/** How long the recovery has, once it has started, to take the first lock it takes before the other updater makes its second claim. */
const RECOVERY_HEAD_START_MS = 2_000;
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

/** What a child does. `record` takes the closure lock, writes a recovery record naming itself and waits to be killed.
 *  `cg` takes the closure lock the way a recovery does, then the global lock the way an update does. `gc` takes the global lock,
 *  then the closure lock the way a forward update does. Both pair children say `first`, wait for `go`, then say what the second
 *  claim did and how long it took, as a bucket. */
const CHILD = `
import { claimGlobalNpmUpdateLock, claimUpdateClosureAccess, updateClosureOwner, writeUpdateRecovery } from ${JSON.stringify(WORKSPACE)};
const [kind, root, phase] = process.argv.slice(1);
const say = (line) => process.stdout.write(line + "\\n");
const bucket = (ms) => (ms < 100 ? "under-100ms" : ms < 1000 ? "under-1s" : ms < 5000 ? "under-5s" : "over-5s");
const record = (as, resume) => writeUpdateRecovery(resume
  ? { previous: "0.13.1", target: "0.164.6", installed: "0.13.1", phase: as, reason: "scratch record", owner: updateClosureOwner(), snapshot: process.env.LOCK_ORDER_SNAPSHOT, execution: "/scratch/execution.json" }
  : { previous: "1.0.0", target: "2.0.0", installed: "1.0.0", phase: as, reason: "scratch record", owner: updateClosureOwner() });
const global = () => claimGlobalNpmUpdateLock(root, { waitMs: 600000, renew: true });
const closureRecovering = () => claimUpdateClosureAccess(true);
const closure = () => claimUpdateClosureAccess();
const hold = () => setInterval(() => {}, 1000);
if (kind === "record") {
  closureRecovering();
  record("replacing", phase === "resume");
  say("ready");
  hold();
} else {
  const [first, second] = kind === "cg" ? [closureRecovering, global] : [global, closure];
  const releaseFirst = first();
  if (kind === "cg" && phase === "restoring") record("restoring");
  say("first");
  await new Promise((done) => process.stdin.once("data", done));
  const started = Date.now();
  try { second(); say("both " + bucket(Date.now() - started)); }
  catch { releaseFirst(); say("refused " + bucket(Date.now() - started)); }
  hold();
}
`;

interface Child { readonly proc: ChildProcess; readonly lines: string[]; said(prefix: string): string | undefined }

const scratch = mkdtempSync(join(tmpdir(), "cotal-lock-order-"));
const children: Child[] = [];
let scenarios = 0;

function scenario(): { env: NodeJS.ProcessEnv; root: string } {
  const dir = join(scratch, String(++scenarios));
  const home = join(dir, "home");
  const root = join(dir, "prefix", "lib", "node_modules");
  const snapshot = join(dir, "config", "cotal", ".update-snapshot-scratch");
  mkdirSync(join(home, ".cotal"), { recursive: true, mode: 0o700 });
  mkdirSync(snapshot, { recursive: true, mode: 0o700 });
  mkdirSync(root, { recursive: true });
  return {
    env: { HOME: home, COTAL_HOME: join(home, ".cotal"), XDG_CONFIG_HOME: join(dir, "config"), TMPDIR: scratch, LOCK_ORDER_ROOT: root, LOCK_ORDER_SNAPSHOT: snapshot },
    root,
  };
}

const RECOVERY_CHILD = fileURLToPath(new URL("./_update-lock-order-recovery.ts", import.meta.url));

/** `kind` runs the inline script above. `recovery` runs the real interrupted update recovery of the update command. */
function start(kind: "record" | "cg" | "gc" | "recovery", where: { env: NodeJS.ProcessEnv; root: string }, phase = "none"): Child {
  const argv = kind === "recovery" ? ["--import", "tsx", RECOVERY_CHILD] : ["--input-type=module", "-e", CHILD, kind, where.root, phase];
  const proc = spawn(process.execPath, argv, { env: where.env, stdio: ["pipe", "pipe", "ignore"] });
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

/** A dead updater's record: a child takes the closure lock, writes the record naming itself, and is killed. */
async function leaveDeadRecord(where: { env: NodeJS.ProcessEnv; root: string }): Promise<boolean> {
  const dead = start("record", where, "resume");
  const ready = await until(() => dead.said("ready") !== undefined, SETUP_MS);
  await stop(dead);
  return ready;
}

/** Both children take their first locks, are released together, and are given WAIT_MS for their second claims. */
async function race(pair: readonly [Child, Child]): Promise<{ setUp: boolean; answered: number; said: string[] }> {
  const setUp = await until(() => pair.every((child) => child.said("first") !== undefined), SETUP_MS);
  if (!setUp) return { setUp, answered: 0, said: [] };
  for (const child of pair) child.proc.stdin!.write("go\n");
  const answered = () => pair.filter((child) => child.said("both") !== undefined || child.said("refused") !== undefined).length;
  await until(() => answered() === pair.length, WAIT_MS);
  return { setUp, answered: answered(), said: pair.map((child) => child.lines.find((line) => line.startsWith("both") || line.startsWith("refused")) ?? "waiting") };
}

try {
  const names = {
    cgAlone: "a closure then global claim, alone, holds both locks within the wait",
    gcAlone: "a global then closure claim, alone, holds both locks within the wait",
    live: "a closure holder with a live restore record, against a global holder, is settled within the wait",
    dead: "the interrupted update recovery over a dead updater's record, against a global holder, does not leave the holder waiting",
  };

  for (const [name, kind] of [[names.cgAlone, "cg"], [names.gcAlone, "gc"]] as const) {
    const alone = start(kind, scenario());
    const ready = await until(() => alone.said("first") !== undefined, SETUP_MS);
    if (!ready) { notReached(name, "the child did not take its first lock"); continue; }
    alone.proc.stdin!.write("go\n");
    const held = await until(() => alone.said("both") !== undefined, WAIT_MS);
    console.log(`  control ${kind}-alone: second-claim=${(alone.lines.find((line) => line.startsWith("both") || line.startsWith("refused")) ?? "waiting").replace(" ", "-")}`);
    cell(name, held);
  }

  const live = scenario();
  const liveSides = [start("cg", live, "restoring"), start("gc", live)] as const;
  const liveRace = await race(liveSides);
  console.log(`  live-record pair: first-locks=${liveRace.setUp ? "both" : "not-both"} second-claims-answered=${liveRace.answered} closure-then-global=${liveRace.said[0] ?? "none"} global-then-closure=${liveRace.said[1] ?? "none"}`);
  if (!liveRace.setUp) notReached(names.live, "a child did not take its first lock");
  else cell(names.live, liveRace.answered >= 1);

  const dead = scenario();
  if (!(await leaveDeadRecord(dead))) notReached(names.dead, "the dead updater's record was not written");
  else {
    // The update command's own recovery over the dead record, against an updater that already holds the global lock. The updater holds
    // its lock first; the recovery then starts and is given time to take whatever lock it takes first, and only then is the updater told
    // to make its closure claim.
    const updater = start("gc", dead);
    const holding = await until(() => updater.said("first") !== undefined, SETUP_MS);
    const recovery = start("recovery", dead);
    const started = holding && await until(() => recovery.said("started") !== undefined, SETUP_MS);
    if (!started) notReached(names.dead, "the updater did not hold the global lock or the recovery did not start");
    else if (await sleep(RECOVERY_HEAD_START_MS), recovery.said("recovered") !== undefined || recovery.said("failed") !== undefined) {
      // A recovery that ended before the updater claimed has released what it held, so the question was never put.
      console.log(`  dead-record pair: recovery-started=yes recovery-ended-before-the-claim=yes`);
      notReached(names.dead, "the recovery ended before it could be waiting on the global lock");
    } else {
      updater.proc.stdin!.write("go\n");
      const settled = await until(() => updater.said("both") !== undefined || updater.said("refused") !== undefined, WAIT_MS);
      const said = updater.lines.find((line) => line.startsWith("both") || line.startsWith("refused")) ?? "waiting";
      console.log(`  dead-record pair: recovery-started=yes updater-second-claim=${said.replace(" ", "-")} recovery-ended=${recovery.said("recovered") !== undefined || recovery.said("failed") !== undefined ? "yes" : "no"}`);
      cell(names.dead, settled);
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
console.log(`update-lock-order.smoke: ${passed} passed, ${failed} failed, ${unreached} not reached`);
emitSentinel({ passed, failed });
process.exit(failed > 0 || unreached > 0 ? 1 : 0);
