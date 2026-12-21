/**
 * `cotal update` puts a split folder's delivery record back on the process that serves it.
 *
 * THE DEFECT THIS SUITE EXISTS TO CATCH. A release before the controller fence stopped a
 * controller-owned delivery daemon as a plain local process and started a plain one in its place,
 * so the stack's delivery instance record kept naming the process the fence had stopped while the
 * plain record named the daemon that serves. In that state bare `status` reads the responder as
 * gone while `status --components` reads it serving, `cotal up` refuses, and `cotal down` refuses.
 * The cut that made the state does not run again, so nothing repaired a folder already split.
 *
 * THE FIXTURE MAKES THE STATE THE WAY THAT RELEASE MADE IT, with the two library calls its fence
 * made, in its order: `stopLocalProcess(DELIVERY_PROCESS, ctx)` on a stack `cotal up` started, then
 * `ensureDelivery({ space, server, open: !spaceAuth })`.
 *
 * WHICH PATH THE CELLS DRIVE. Every `cotal update` here is run with `--space`, so it takes the
 * command's reconcile pass, which is the one path the repair step runs on. The suite grades no
 * other path: `cotal update --self` returning with no newer version never reaches the step, and
 * the Windows return sits above it on a platform the cut that makes this state never ran on.
 *
 * THE MANAGER IS THE PRODUCT'S OWN. `space create` plus `up -d` starts the broker, the delivery
 * member and a real Manager under the service controller, the route
 * implementations/cli/smoke/spawn-folder-live.smoke.ts uses for the stack it then asks over the
 * mesh. An earlier revision of this suite stood a sleeping process in for the Manager and the
 * update never reached the repair: the continuity check asks the Manager for its status over the
 * mesh at update-continuity.ts:467 and throws at :476 when nothing answers a pinned instance, which
 * fails the whole update at :149 before the extension pass and the repair step. A stand-in that
 * answered those calls would be a second implementation of the Manager, and the suite would be
 * grading the stand-in, so the product's own Manager runs instead.
 *
 * THE CONTROLS ARE IN THE CELLS. The repair cell requires the split state before it grades the
 * update, so a green cell cannot come from a folder that was never split. The silence cells are
 * each graded beside a run of the same command, over the same folder, that had to speak: the repair
 * cell runs a second `cotal update` on the folder it just repaired and requires it to say nothing
 * and change no pid, with the repair line from a few rows up as its control, and the second cell
 * leaves both records naming nothing running, requires silence, then makes the split and requires
 * the next update to print the repair line. Both reject every spelling the step prints about their
 * folder rather than the success one alone. A third cell holds the root's whole-stack lock through
 * the product's own `acquireStackOperationLock`, which is what a concurrent `cotal down` holds, and
 * requires the repair to decline and to stop no daemon, then releases the hold and requires the next
 * `cotal update` to repair the same folder. The extension-pass check is the gate the step sits
 * behind; it is not evidence the step ran, because both lines it reads are printed before the call,
 * so it is read into the silence rows rather than standing as a row that claims more than it shows.
 *
 * WHICH CELL BINDS WHICH OUTCOME. The step ends every root it looks at on one of agree, repaired,
 * not-repaired, held, conflict, unprovable and unreadable, and prints a line for all but agree.
 * `repaired` is the first cell, the second cell's second update and the third cell's second update,
 * `held` the third cell's first update, and `agree` the first cell's second update and the second
 * cell's first update. Agreement prints nothing and the update exposes no machine-readable result
 * to read it from (`--json` is refused outside `--check`, `--auto` and `--notify`), so each cell
 * that grades it also makes its own folder speak through the same entry point.
 *
 * EACH CELL STOPS THE STACK IT STARTED AND PROVES IT. The teardown reads every pid the stack
 * recorded, from the journal member row and the member's instance record, never from a program
 * name or an argument pattern, and ends every one that outlived `cotal down` by that exact recorded
 * pid. It reports what it had to signal either way. It fails its own cell when a process survives
 * that, and when a cell whose own rows all passed left the teardown something to end or gave it a
 * `cotal down` that did not exit 0. Every cell therefore has to leave its folder in a state `down`
 * can stop, which a split folder is not.
 *
 * NOT COVERED HERE: the path where the plain daemon stops and the member start then fails. No
 * entry point reaches it without changing product code or planting a record the product never
 * writes, so the restore it runs is unproven by this suite.
 *
 * ALSO NOT COVERED: the `unreadable` outcome and the two scan lines. All three need a record read
 * to fail between the update's own admission and the step's read. Damaging the journal of the
 * folder the update runs in is read by the update's own target resolution first, which refuses
 * before the step, and these cells name a space on every `cotal update`, which is what the folder
 * scan filters the registry by, so a second root cannot carry the damage instead. None is reachable
 * from a command, so none is graded.
 *
 * ALSO NOT COVERED: the `conflict` outcome. It needs a root whose stack-made registration this
 * machine lost, replaced with a hand-registered one, or recorded against a broker address the
 * product cannot take apart, and the product refuses every command route to all three while the
 * stack runs: `meshes add` will not replace a registration whose origin is not `manual`, with or
 * without `--force` (implementations/cli/src/commands/space-registration.ts), `meshes rm` refuses a
 * record whose root has a live recorded pid, and the one sequence that does leave a manual
 * registration (stop the stack, `meshes rm`, `meshes add --force`) is undone by the next `cotal up`,
 * which records the root again as a stack this machine started. The addresses on both sides are
 * written by the product from a `--server` a broker answered on, so neither is one it cannot
 * compare. Reaching any of them here would mean writing a registration the product refuses to
 * write, so none is written and none is graded.
 *
 * ALSO NOT COVERED: the `unprovable` outcome. It needs a member reading a state other than gone
 * beside a plain record naming a different live process, a journal delivery row naming an instance
 * record this host cannot resolve, or a row naming no launched instance while a plain daemon runs.
 * Reaching `foreign-pid` needs the member's
 * pid reused by a live process, `unreadable` needs a process with no readable creation pin,
 * `foreign-host` and `previous-boot` need another machine or another boot, `unresolved-launch`
 * needs a start interrupted inside its readiness wait, `members-running` is Windows only, and an
 * unresolvable member needs its journal row or its instance record edited behind the stack. None is
 * reachable here without planting a record the product never writes, so none is planted and none is
 * graded.
 *
 * Usage: pnpm smoke:split-stack-repair
 */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type SpaceAuth } from "@cotal-ai/core";
import { createSuite, freePort } from "@cotal-ai/smoke-kit";
import {
  authDir,
  DELIVERY_PIDFILE,
  DELIVERY_PROCESS,
  loadSpaceAuth,
  localProcessPath,
  MANAGER_PIDFILE,
  parsePid,
  readPidfile,
  releaseMaintenanceLock,
} from "@cotal-ai/workspace";
import { stopLocalProcess } from "../src/lib/local-process-stop.js";
import { instanceProjection, observeServiceProcess, serviceInstances, type ServiceProcessState } from "../src/lib/service-instances.js";
import { acquireStackOperationLock, readStackJournal, STACK_DEFINITION } from "../src/lib/stack-journal.js";

const { check, failed, finish } = createSuite();

/** The line the repair prints for the folder it put back. */
const repairLine = (space: string) => `repaired the delivery record of ${space}`;

/** Any line the repair step prints about one folder, whichever way it ended. The success spelling
 *  is `✓ repaired the delivery record of <space>` and the failure spelling is `! the delivery
 *  record of <space> was not repaired`, so a silence row that rejected only the first accepted a
 *  run that attempted the repair and failed before signalling, leaving every later pid assertion
 *  true. */
const repairMention = (space: string) => `delivery record of ${space}`;

/** The two lines the step prints about its own scan rather than about one folder. Neither names a
 *  space, so a cell asserting that nothing was said about its folder rejects them on their own. */
const SCAN_LINES = [
  "the delivery records of this machine's local stacks were not checked",
  "not every local stack was checked for a split delivery record",
] as const;

interface CliRun { status: number | null; stdout: string; stderr: string }

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

function stripAnsi(text: string): string {
  return text.replace(/\u001B\[[0-9;]*[A-Za-z]/g, "");
}

function oneLine(text: string, max = 220): string {
  return stripAnsi(text).trim().replace(/\s+/g, " ").slice(0, max);
}

/**
 * What a failing cell prints about a CLI run: every line the run marked as a refusal, with a count
 * so a cut is visible, and the tail where the last one sits.
 *
 * A cell that printed the first 220 characters of `cotal update` lost the refusal itself. The run
 * that found it showed only the version banner and a cut `✗ running mana`, and naming the cause
 * took a second read of the source rather than the output the cell already had.
 */
function diagnosis(run: CliRun, marksMax = 900, tailMax = 600): string {
  const clean = stripAnsi(`${run.stdout}\n${run.stderr}`).trim();
  const marks = clean.split("\n").map((line) => line.trim()).filter((line) => /^[✗!]/.test(line));
  const joined = marks.join(" | ").replace(/\s+/g, " ");
  const shown = joined.length <= marksMax ? joined : `${joined.slice(0, marksMax)}…`;
  const tail = clean.slice(-tailMax).replace(/\s+/g, " ");
  return `exit=${String(run.status)} marks=${marks.length}[${shown}] tail=${tail}`;
}

/** The update's extension heading, printed once its Manager continuity check admitted this folder
 *  (update.ts:845). Before it, the command has already returned. */
const PAST_CONTINUITY = "Built-in connectors and extensions";
/** The line the update prints when its extension pass reported current (update.ts:898), which is
 *  the one gate the repair step runs behind (update.ts:914). */
const PAST_EXTENSION_GATE = "Cotal updates the managed pi connector";

/**
 * Whether this `cotal update` got through its extension pass, which is the gate the repair step
 * runs behind.
 *
 * It does NOT prove the repair step ran. Both lines are printed before the call, so a build with
 * the hook removed still passes this. What it catches is the failure it was written for: an update
 * that stopped at its Manager continuity check prints neither, and a cell asserting silence would
 * otherwise read that as the repair leaving a healthy folder alone. A cell that needs proof the
 * step ran reads a line the step itself printed.
 */
function ranExtensionPass(output: string): { ok: boolean; detail: string } {
  const admitted = output.includes(PAST_CONTINUITY);
  const gate = output.includes(PAST_EXTENSION_GATE);
  return { ok: admitted && gate, detail: `pastContinuity=${admitted} pastExtensionGate=${gate}` };
}

function sandboxedCliEnv(
  cotalHome: string,
  xdgHome: string,
  extra: Record<string, string> = {},
): NodeJS.ProcessEnv {
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_") && key !== "npm_config_registry"),
  );
  return {
    ...inherited,
    HOME: cotalHome,
    COTAL_HOME: cotalHome,
    XDG_CONFIG_HOME: xdgHome,
    COTAL_NO_UPDATE_CHECK: "1",
    COTAL_TELEMETRY: "off",
    DO_NOT_TRACK: "1",
    ...extra,
  };
}

function runCliAsync(
  args: readonly string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number },
): Promise<CliRun> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [...args], {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
    child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    const timer = setTimeout(() => {
      try { child.kill("SIGTERM"); } catch { /* ignore */ }
    }, opts.timeoutMs);
    timer.unref();
    child.once("error", (err) => { clearTimeout(timer); rejectRun(err); });
    child.once("close", (code) => { clearTimeout(timer); resolveRun({ status: code, stdout, stderr }); });
  });
}

function livePidAlive(pid: number | undefined): boolean {
  if (pid === undefined) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** The local record stores key off `COTAL_HOME`, so every read of them runs under the fixture's. */
function withCotalHome<T>(cotalHome: string, read: () => T): T {
  const prevHome = process.env.COTAL_HOME;
  process.env.COTAL_HOME = cotalHome;
  try {
    return read();
  } finally {
    if (prevHome === undefined) delete process.env.COTAL_HOME;
    else process.env.COTAL_HOME = prevHome;
  }
}

/** `ensureDelivery` and the product's local stop resolve their root from the working directory, so
 *  the fixture's folder and home are held for the whole call. */
async function inFolder<T>(ws: string, cotalHome: string, run: () => Promise<T>): Promise<T> {
  const prevHome = process.env.COTAL_HOME;
  const prevCwd = process.cwd();
  process.env.COTAL_HOME = cotalHome;
  process.chdir(ws);
  try {
    return await run();
  } finally {
    process.chdir(prevCwd);
    if (prevHome === undefined) delete process.env.COTAL_HOME;
    else process.env.COTAL_HOME = prevHome;
  }
}

/** One pidfile's recorded pid, by the path the product resolves for that record. */
function pidfilePid(ws: string, space: string, template: string): number | undefined {
  try {
    const raw = readPidfile(localProcessPath(template, { root: ws, space }));
    return raw === undefined ? undefined : parsePid(raw);
  } catch {
    return undefined;
  }
}

/** The pid of the service instance record the journal's delivery member names. */
function memberPid(ws: string, cotalHome: string, space: string): number | undefined {
  return withCotalHome(cotalHome, () => {
    const journal = readStackJournal(ws)?.journal;
    const instanceId = journal?.space === space ? journal.members.find((row) => row.role === "delivery")?.instanceId : undefined;
    if (!instanceId) return undefined;
    const instance = serviceInstances(space, STACK_DEFINITION.delivery).find((row) => row.name === instanceId);
    return instance === undefined ? undefined : instanceProjection(instance).pid ?? undefined;
  });
}

/** The process state the product itself observes for the journal's delivery member, which is the
 *  value the repair's own test reads. `none` means the journal or the record named no member. */
function memberState(ws: string, cotalHome: string, space: string): ServiceProcessState | "none" {
  return withCotalHome(cotalHome, () => {
    const journal = readStackJournal(ws)?.journal;
    const instanceId = journal?.space === space ? journal.members.find((row) => row.role === "delivery")?.instanceId : undefined;
    if (!instanceId) return "none";
    const instance = serviceInstances(space, STACK_DEFINITION.delivery).find((row) => row.name === instanceId);
    return instance === undefined ? "none" : observeServiceProcess(instance.record.value);
  });
}

/** Every pid this stack recorded for a member, from the journal row and the member's own instance
 *  record. A controller stack writes no `.cotal/nats.pid`. */
function recordedMemberPids(ws: string, cotalHome: string, space: string): { role: string; pid: number }[] {
  return withCotalHome(cotalHome, () => {
    const journal = readStackJournal(ws)?.journal;
    if (journal?.space !== space) return [];
    const found: { role: string; pid: number }[] = [];
    for (const row of journal.members) {
      const instanceId = row.instanceId;
      const instance = instanceId === null ? undefined : serviceInstances(space, STACK_DEFINITION[row.role]).find((item) => item.name === instanceId);
      const pid = row.process?.pid ?? (instance === undefined ? undefined : instanceProjection(instance).pid ?? undefined);
      if (pid !== undefined) found.push({ role: row.role, pid });
    }
    return found;
  });
}

/** Whether the plain-status row reads bound. The stale and unbound rows both spell their verdict
 *  `NOT BOUND`, so the lower-case word is the bound row's alone. */
function rowReadsBound(text: string): boolean {
  const row = stripAnsi(text).split("\n").find((line) => line.includes("Delivery responder"));
  return row !== undefined && !row.includes("NOT BOUND") && /\bbound\b/.test(row);
}

/** One recorded process the teardown found still running, ended by that exact recorded pid. */
async function endRecordedProcess(pid: number): Promise<string> {
  if (!livePidAlive(pid)) return "stopped";
  try { process.kill(pid, "SIGTERM"); } catch { return "stopped"; }
  for (let i = 0; i < 40 && livePidAlive(pid); i++) await sleep(250);
  if (!livePidAlive(pid)) return "left-running-sigterm-ended-it";
  try { process.kill(pid, "SIGKILL"); } catch { /* raced to exit */ }
  for (let i = 0; i < 20 && livePidAlive(pid); i++) await sleep(250);
  return livePidAlive(pid) ? "left-running-and-survived-sigkill" : "left-running-sigkill-ended-it";
}

interface TeardownVerdict { readonly ok: boolean; readonly detail: string }

interface ControllerStackFixture {
  readonly ws: string;
  readonly cotalHome: string;
  readonly server: string;
  readonly deliveryPid: number;
  readonly open: boolean;
  /** The `up` the fixture started this stack with, flags included, for the cell that repeats it. */
  readonly upArgs: readonly string[];
  readonly cli: (args: readonly string[], timeoutMs?: number) => Promise<CliRun>;
  readonly update: () => Promise<CliRun>;
  /** Add this folder's recorded pids to the set the teardown proves gone. A `down` that works
   *  removes the records with them, so every generation is read while its records are still there. */
  readonly notePids: () => void;
  /** Stop the stack and end every recorded process that outlives it. `cellFailed` says whether the
   *  cell's own rows already reported a failure: the cleanup runs and is reported either way, and
   *  only a cell whose own rows all passed is additionally held to a `down` that needed no signal
   *  after it. */
  readonly close: (cellFailed: boolean) => Promise<TeardownVerdict>;
}

async function openControllerStack(
  root: string,
  label: string,
  space: string,
  distCli: string,
  sharedXdgHome: string,
): Promise<ControllerStackFixture> {
  const ws = join(root, label, "ws");
  const cotalHome = join(root, label, "home");
  mkdirSync(ws, { recursive: true, mode: 0o700 });
  mkdirSync(cotalHome, { recursive: true, mode: 0o700 });
  const server = `nats://127.0.0.1:${await freePort()}`;
  const env = sandboxedCliEnv(cotalHome, sharedXdgHome, { COTAL_ALLOW_CHECKOUT_SEED: "1" });
  const cli = async (args: readonly string[], timeoutMs = 180_000) =>
    await runCliAsync([distCli, ...args], { cwd: ws, env, timeoutMs });
  const tail = (r: CliRun) => oneLine(`${r.stdout}\n${r.stderr}`).slice(-220);
  // The product's own Manager, not a stand-in: the update's continuity check asks it for its status
  // over the mesh and fails the whole command when nothing answers.
  const upArgs = ["up", "-d", "--server", server, "--space", space];

  const recorded = new Map<number, string>();
  const notePids = (): void => {
    for (const row of recordedMemberPids(ws, cotalHome, space)) recorded.set(row.pid, row.role);
    for (const [template, role] of [[MANAGER_PIDFILE, "manager-record"], [DELIVERY_PIDFILE, "delivery-record"]] as const) {
      const pid = pidfilePid(ws, space, template);
      if (pid !== undefined && !recorded.has(pid)) recorded.set(pid, role);
    }
  };

  const close = async (cellFailed: boolean): Promise<TeardownVerdict> => {
    notePids();
    // A cell that already stopped its own stack leaves nothing to stop, and a second `down` over a
    // stopped mesh answers about that, not about this teardown. Only a stack still running is
    // stopped here.
    const standing = [...recorded].filter(([pid]) => livePidAlive(pid));
    let down: CliRun | undefined;
    let threw: string | undefined;
    if (standing.length) {
      try { down = await cli(["down", "--yes", "--space", space], 120_000); }
      catch (error) { threw = error instanceof Error ? error.message : String(error); }
    }
    // `down` refuses while the folder is split, which is the defect itself, so the teardown never
    // depends on it: every recorded pid is ended afterwards whatever it answered.
    const left: string[] = [];
    const survived: string[] = [];
    for (const [pid, role] of recorded) {
      const ended = await endRecordedProcess(pid);
      if (ended === "stopped") continue;
      left.push(`${role}:${pid}:${ended}`);
      if (ended === "left-running-and-survived-sigkill") survived.push(`${role}:${pid}`);
    }
    const ran = down ? String(down.status) : threw === undefined ? "skipped-nothing-alive" : `threw:${oneLine(threw, 120)}`;
    const detail = `space=${space} down=${ran} recordedPids=${recorded.size} standing=${standing.length}`
      + ` left=${left.length ? left.join(",") : "none"} survived=${survived.length ? survived.join(",") : "none"} cellFailed=${cellFailed}`
      + (down && down.status !== 0 ? ` down-said=${diagnosis(down)}` : "");
    // A process the teardown could not end is always this cell's failure. A `down` the teardown
    // ran and that did not exit 0, and anything it had to end by signal, are this cell's failure
    // too, unless the cell already reported why. A cell that stopped its own stack leaves the
    // teardown no `down` to run and is held to the other two.
    const stopped = left.length === 0 && (down === undefined || down.status === 0);
    return { ok: survived.length === 0 && (cellFailed || stopped), detail };
  };

  try {
    const created = await cli(["space", "create", space]);
    if (created.status !== 0) throw new Error(`space-create-refused:${tail(created)}`);
    const up = await cli(upArgs);
    if (up.status !== 0) throw new Error(`up-refused:${tail(up)}`);
    const deliveryPid = pidfilePid(ws, space, DELIVERY_PIDFILE);
    if (deliveryPid === undefined || !livePidAlive(deliveryPid)) throw new Error(`up-recorded-no-delivery:${tail(up)}`);
    // The Manager this update's continuity check reads. `up` writes its instance identity and the
    // delivery-aware marker itself, so nothing here plants a Manager record.
    const managerMember = withCotalHome(cotalHome, () => {
      const journal = readStackJournal(ws)?.journal;
      return journal?.space === space ? journal.members.find((row) => row.role === "manager")?.instanceId : undefined;
    });
    if (managerMember === undefined) throw new Error(`up-started-no-manager-member:${tail(up)}`);

    const auth = withCotalHome(cotalHome, (): SpaceAuth | undefined => loadSpaceAuth(authDir(ws), space));
    if (!auth) throw new Error("space-auth-written-by-up-not-readable");

    const update = async (): Promise<CliRun> => await runCliAsync([distCli, "update", "--space", space], {
      cwd: ws,
      env: sandboxedCliEnv(cotalHome, sharedXdgHome, { COTAL_ALLOW_CHECKOUT_SEED: "1" }),
      timeoutMs: 300_000,
    });

    notePids();
    return { ws, cotalHome, server, deliveryPid, open: !auth, upArgs, cli, update, notePids, close };
  } catch (error) {
    const verdict = await close(true);
    throw new Error(`${error instanceof Error ? error.message : String(error)} · teardown[${verdict.ok ? "ok" : "FAILED"}]:${verdict.detail}`);
  }
}

/**
 * Make the split with the two library calls the earlier release's fence made, in its order:
 * `stopLocalProcess(DELIVERY_PROCESS, ctx)`, then `ensureDelivery({ space, server, open })`.
 *
 * The second call re-execs the CLI's own entry for the daemon it starts and refuses to re-exec
 * anything else, and under `tsx` the running entry is this file. So the built entry this fixture
 * already drives goes on `process.argv[1]` first and the call is reached through a dynamic import,
 * which is the route implementations/cli/smoke/delivery-explicit-space.smoke.ts takes to the same
 * module. The daemon that results is the ordinary detached one: it writes its own pid and pin into
 * `.cotal/delivery.<spaceKey>.pid`, which is the record the old fence's restore produced. Nothing
 * here writes a pidfile or a pin.
 */
async function splitTheStack(live: ControllerStackFixture, space: string, distCli: string): Promise<void> {
  await stopTheDeliveryMember(live, space);
  await startThePlainDaemon(live, space, distCli);
}

/** The fence's first call. It also removes the plain delivery record, so a folder left here has a
 *  member that is gone and no plain record at all: both records name nothing running. */
async function stopTheDeliveryMember(live: ControllerStackFixture, space: string): Promise<void> {
  await inFolder(live.ws, live.cotalHome, () => stopLocalProcess(DELIVERY_PROCESS, { root: live.ws, space }));
}

/** The fence's second call, which is what turns the state above into the split. */
async function startThePlainDaemon(live: ControllerStackFixture, space: string, distCli: string): Promise<void> {
  const previousEntry = process.argv[1];
  process.argv[1] = distCli;
  try {
    const { ensureDelivery } = await import("../src/lib/delivery-proc.js");
    await inFolder(live.ws, live.cotalHome, () => ensureDelivery({ space, server: live.server, open: live.open }));
  } finally {
    process.argv[1] = previousEntry;
  }
}

/** How long the repaired responder is given to bind, polled rather than slept. */
const BOUND_DEADLINE_MS = 90_000;
const BOUND_POLL_MS = 2_000;

/** Bare `status` until its responder row reads bound, or until the deadline passes. The
 *  replacement daemon takes shard 0 over from the one the repair stopped, and that handover can
 *  wait out the stopped holder's lease, so this read is the one the cell polls. */
async function readBareRowUntilBound(
  distCli: string,
  live: ControllerStackFixture,
  sharedXdgHome: string,
  space: string,
): Promise<{ bound: boolean; polls: number; run: CliRun }> {
  const env = sandboxedCliEnv(live.cotalHome, sharedXdgHome);
  const deadline = Date.now() + BOUND_DEADLINE_MS;
  let polls = 0;
  for (;;) {
    polls++;
    const run = await runCliAsync([distCli, "status", "--space", space], { cwd: live.ws, env, timeoutMs: 60_000 });
    if (rowReadsBound(`${run.stdout}\n${run.stderr}`)) return { bound: true, polls, run };
    if (Date.now() >= deadline) return { bound: false, polls, run };
    await sleep(BOUND_POLL_MS);
  }
}

const REPAIR_SPACE = "repair_split_cell";
const QUIET_SPACE = "repair_quiet_cell";
const LOCKED_SPACE = "repair_locked_cell";

async function runRepairCell(scratchRoot: string, sharedXdgHome: string, distCli: string): Promise<void> {
  const name = "update-repairs-a-split-delivery-record";
  const failedBefore = failed();
  let live: ControllerStackFixture;
  try {
    live = await openControllerStack(scratchRoot, "repair-split", REPAIR_SPACE, distCli, sharedXdgHome);
  } catch (error) {
    check(name, false, `fixture-stack-did-not-come-up:${oneLine(error instanceof Error ? error.message : String(error), 900)}`);
    return;
  }

  try {
    await splitTheStack(live, REPAIR_SPACE, distCli);
    const splitMember = memberPid(live.ws, live.cotalHome, REPAIR_SPACE);
    // The product's own observation, not a liveness proxy for it: the repair fires on `gone`, and a
    // fixture that landed on any other state would otherwise be graded as if it were the split.
    const splitState = memberState(live.ws, live.cotalHome, REPAIR_SPACE);
    const splitPlain = pidfilePid(live.ws, REPAIR_SPACE, DELIVERY_PIDFILE);
    const split = splitMember !== undefined && splitState === "gone"
      && splitPlain !== undefined && livePidAlive(splitPlain) && splitPlain !== splitMember;
    const control = `member=${splitMember ?? "none"} state=${splitState} plain=${splitPlain ?? "none"}`;
    if (!split) {
      check(name, false, `the-fixture-did-not-reach-the-split-state · ${control}`);
      return;
    }

    live.notePids();
    const update = await live.update();
    const output = stripAnsi(`${update.stdout}\n${update.stderr}`);
    // Read the records first: they settle with the start the update awaited, and nothing after
    // this reads them again.
    live.notePids();
    const repaired = memberPid(live.ws, live.cotalHome, REPAIR_SPACE);
    const plain = pidfilePid(live.ws, REPAIR_SPACE, DELIVERY_PIDFILE);

    const ranPass = ranExtensionPass(output);
    check(`${name}-update-exit`, update.status === 0, `${control} · ${diagnosis(update)}`);
    check(`${name}-update-ran-its-extension-pass`, ranPass.ok, `${ranPass.detail} · ${diagnosis(update)}`);
    check(`${name}-update-says-so`, output.includes(repairLine(REPAIR_SPACE)), `${ranPass.detail} · ${diagnosis(update)}`);
    check(
      `${name}-record-follows-the-serving-daemon`,
      repaired !== undefined && plain !== undefined && repaired === plain && livePidAlive(repaired),
      `${control} · member=${repaired ?? "none"} plain=${plain ?? "none"} alive=${livePidAlive(repaired)}`,
    );
    check(`${name}-old-plain-daemon-is-gone`, !livePidAlive(splitPlain), `oldPlain=${splitPlain}`);

    // The replacement daemon takes shard 0 over from the one the repair stopped, and that handover
    // waits out the stopped holder's lease, so the row is polled to a deadline rather than read once.
    const bare = await readBareRowUntilBound(distCli, live, sharedXdgHome, REPAIR_SPACE);
    check(
      `${name}-bare-status-reads-bound`,
      bare.bound,
      `polls=${bare.polls} exit=${String(bare.run.status)} · row=${oneLine(`${bare.run.stdout}\n${bare.run.stderr}`)}`,
    );

    // AGREEMENT, WITH THIS CELL'S OWN CONTROL. The folder the rows above just repaired is now a
    // healthy one, and the step prints nothing for a folder whose records agree. The control is the
    // `✓ repaired the delivery record of <space>` line the first update printed a few rows up: same
    // folder, same entry point, same command, one update that spoke and one that must not. A build
    // with the step removed fails that first row, so silence here cannot be green by omission. The
    // run also has to have reached the step's gate, which is why the extension pass is read into
    // the same row rather than trusted separately.
    const quiet = await live.update();
    const quietOut = stripAnsi(`${quiet.stdout}\n${quiet.stderr}`);
    live.notePids();
    const quietMember = memberPid(live.ws, live.cotalHome, REPAIR_SPACE);
    const quietPlain = pidfilePid(live.ws, REPAIR_SPACE, DELIVERY_PIDFILE);
    const quietPass = ranExtensionPass(quietOut);
    check(`${name}-the-next-update-exits-zero`, quiet.status === 0, diagnosis(quiet));
    // Every spelling, not the success one alone: the step prints one line per folder for each of
    // repaired, not-repaired, held, conflict, unprovable and unreadable, all of which name this
    // space, plus two lines about the scan that name none.
    check(
      `${name}-the-next-update-says-nothing-about-the-repaired-folder`,
      quietPass.ok && !quietOut.includes(repairMention(REPAIR_SPACE)) && !SCAN_LINES.some((line) => quietOut.includes(line)),
      `${quietPass.detail} · ${diagnosis(quiet)}`,
    );
    check(
      `${name}-the-next-update-keeps-the-repaired-pids`,
      quietMember === repaired && quietPlain === plain && livePidAlive(quietMember)
      && memberState(live.ws, live.cotalHome, REPAIR_SPACE) === "running",
      `member=${quietMember ?? "none"} plain=${quietPlain ?? "none"} wasMember=${repaired ?? "none"} wasPlain=${plain ?? "none"}`
      + ` state=${memberState(live.ws, live.cotalHome, REPAIR_SPACE)}`,
    );

    // The two commands the split state refused. Both run against the stack the repair put back,
    // with its own Manager still up, which is the state an operator is left in.
    const up = await live.cli(live.upArgs);
    check(`${name}-up-exits-zero`, up.status === 0, diagnosis(up));
    const down = await live.cli(["down", "--yes", "--space", REPAIR_SPACE], 120_000);
    check(`${name}-down-exits-zero`, down.status === 0, diagnosis(down));
  } finally {
    const teardown = await live.close(failed() > failedBefore);
    check(`${name}-teardown`, teardown.ok, teardown.detail);
  }
}

/**
 * Both delivery records name nothing running, which is agreement, so the step says nothing and
 * starts nothing.
 *
 * This is the other half of the rule the repair reads by: a member that is gone agrees with a plain
 * record that is absent, and disagrees with one naming a live process. The state is made with the
 * fence's FIRST call alone, `stopLocalProcess(DELIVERY_PROCESS, ctx)`, which also removes the plain
 * record, so nothing here writes a record.
 *
 * THE CONTROL IS IN THE CELL. Silence would also be what a build with the step removed prints, so
 * the cell goes on: it runs the fence's second call on the same folder, which makes the split, and
 * requires the next `cotal update` to print the repair line for that same space. One folder, one
 * entry point, one run that must stay quiet and one that must speak. That second run is also what
 * leaves the teardown a folder `cotal down` can stop.
 */
async function runQuietCell(scratchRoot: string, sharedXdgHome: string, distCli: string): Promise<void> {
  const name = "update-is-silent-when-both-delivery-records-name-nothing-running";
  const failedBefore = failed();
  let live: ControllerStackFixture;
  try {
    live = await openControllerStack(scratchRoot, "repair-quiet", QUIET_SPACE, distCli, sharedXdgHome);
  } catch (error) {
    check(name, false, `fixture-stack-did-not-come-up:${oneLine(error instanceof Error ? error.message : String(error), 900)}`);
    return;
  }

  try {
    await stopTheDeliveryMember(live, QUIET_SPACE);
    const goneMember = memberPid(live.ws, live.cotalHome, QUIET_SPACE);
    const goneState = memberState(live.ws, live.cotalHome, QUIET_SPACE);
    const gonePlain = pidfilePid(live.ws, QUIET_SPACE, DELIVERY_PIDFILE);
    const control = `member=${goneMember ?? "none"} state=${goneState} plain=${gonePlain ?? "none"}`;
    if (goneState !== "gone" || gonePlain !== undefined) {
      check(name, false, `the-fixture-did-not-reach-the-both-name-nothing-state · ${control}`);
      return;
    }

    live.notePids();
    const update = await live.update();
    const output = stripAnsi(`${update.stdout}\n${update.stderr}`);
    const ranPass = ranExtensionPass(output);
    check(`${name}-update-exit`, update.status === 0, `${control} · ${diagnosis(update)}`);
    // Every spelling the step can print about this folder, and the two scan lines that name no
    // space. The extension pass is read into this row because a run that stopped before the step's
    // gate is silent for a reason this row does not claim.
    check(
      `${name}-update-says-nothing`,
      ranPass.ok && !output.includes(repairMention(QUIET_SPACE)) && !SCAN_LINES.some((line) => output.includes(line)),
      `${control} · ${ranPass.detail} · ${diagnosis(update)}`,
    );
    // Agreement is left alone, not acted on: this step repairs a record, and it never starts a
    // delivery daemon for a folder that has none.
    check(
      `${name}-starts-no-daemon`,
      memberState(live.ws, live.cotalHome, QUIET_SPACE) === "gone" && pidfilePid(live.ws, QUIET_SPACE, DELIVERY_PIDFILE) === undefined,
      `${control} · stateAfter=${memberState(live.ws, live.cotalHome, QUIET_SPACE)} plainAfter=${pidfilePid(live.ws, QUIET_SPACE, DELIVERY_PIDFILE) ?? "none"}`,
    );

    // The control for the silence above: the same folder, now split by the fence's second call,
    // and the same `cotal update`, which has to speak this time.
    await startThePlainDaemon(live, QUIET_SPACE, distCli);
    const splitPlain = pidfilePid(live.ws, QUIET_SPACE, DELIVERY_PIDFILE);
    if (splitPlain === undefined || !livePidAlive(splitPlain)) {
      check(`${name}-the-control-split-was-made`, false, `plain=${splitPlain ?? "none"} alive=${livePidAlive(splitPlain)}`);
      return;
    }
    live.notePids();
    const second = await live.update();
    const secondOut = stripAnsi(`${second.stdout}\n${second.stderr}`);
    live.notePids();
    const repaired = memberPid(live.ws, live.cotalHome, QUIET_SPACE);
    const repairedPlain = pidfilePid(live.ws, QUIET_SPACE, DELIVERY_PIDFILE);
    check(`${name}-the-split-update-exits-zero`, second.status === 0, diagnosis(second));
    check(`${name}-the-split-update-repairs-it`, secondOut.includes(repairLine(QUIET_SPACE)), diagnosis(second));
    check(
      `${name}-the-split-update-record-follows-the-serving-daemon`,
      repaired !== undefined && repairedPlain !== undefined && repaired === repairedPlain && livePidAlive(repaired),
      `member=${repaired ?? "none"} plain=${repairedPlain ?? "none"} alive=${livePidAlive(repaired)}`,
    );
  } finally {
    const teardown = await live.close(failed() > failedBefore);
    check(`${name}-teardown`, teardown.ok, teardown.detail);
  }
}

/**
 * A whole-stack operation already holds the root, so the repair declines it.
 *
 * The lock is taken through the product's own `acquireStackOperationLock`, which is what every
 * whole-stack operation takes and holds for its whole run, so the state is the one a concurrent
 * `cotal down` puts the root in. Nothing is planted: the lock file is the product's own.
 *
 * This is the row that proves the serialization. Without the lock the repair stops the plain daemon
 * and starts the member while a `down` that planned the member as gone is running, which ends that
 * `down` partial while the repair reports success.
 *
 * The cell then releases the hold and runs the same `cotal update` again, which repairs the folder.
 * A declined root has to be repairable by the next update rather than left split, and a split root
 * is the state `cotal down` refuses, so a cell that stopped after the decline would hand its own
 * teardown a folder no `cotal down` can stop.
 */
async function runLockedCell(scratchRoot: string, sharedXdgHome: string, distCli: string): Promise<void> {
  const name = "update-declines-a-root-another-operation-holds";
  const failedBefore = failed();
  let live: ControllerStackFixture;
  try {
    live = await openControllerStack(scratchRoot, "repair-locked", LOCKED_SPACE, distCli, sharedXdgHome);
  } catch (error) {
    check(name, false, `fixture-stack-did-not-come-up:${oneLine(error instanceof Error ? error.message : String(error), 900)}`);
    return;
  }

  try {
    await splitTheStack(live, LOCKED_SPACE, distCli);
    const splitMember = memberPid(live.ws, live.cotalHome, LOCKED_SPACE);
    const splitState = memberState(live.ws, live.cotalHome, LOCKED_SPACE);
    const splitPlain = pidfilePid(live.ws, LOCKED_SPACE, DELIVERY_PIDFILE);
    const control = `member=${splitMember ?? "none"} state=${splitState} plain=${splitPlain ?? "none"}`;
    if (splitMember === undefined || splitState !== "gone" || splitPlain === undefined || !livePidAlive(splitPlain)) {
      check(name, false, `the-fixture-did-not-reach-the-split-state · ${control}`);
      return;
    }

    live.notePids();
    // Taken and released through the product's own lock calls, the pair every whole-stack
    // operation uses. The release has to happen before the second update, which is the one that
    // repairs the folder, and before the teardown's `cotal down`.
    const lock = withCotalHome(live.cotalHome, () => acquireStackOperationLock(live.ws, "down"));
    let update: CliRun;
    const hold = { released: false };
    try {
      update = await live.update();
    } finally {
      try { releaseMaintenanceLock(lock); hold.released = true; } catch { /* reported with the rows below */ }
    }
    const output = stripAnsi(`${update.stdout}\n${update.stderr}`);
    const ranPass = ranExtensionPass(output);
    const plain = pidfilePid(live.ws, LOCKED_SPACE, DELIVERY_PIDFILE);

    check(`${name}-update-exit`, update.status === 0, `${control} · ${diagnosis(update)}`);
    check(`${name}-update-ran-its-extension-pass`, ranPass.ok, `${ranPass.detail} · ${diagnosis(update)}`);
    check(
      `${name}-says-it-did-not-repair`,
      output.includes(`the delivery record of ${LOCKED_SPACE} was not repaired`)
      && output.includes("No delivery daemon was stopped") && !output.includes(repairLine(LOCKED_SPACE)),
      `${ranPass.detail} · ${diagnosis(update)}`,
    );
    // The lock's own refusal, so a reworded refusal fails here and not on the row above.
    check(`${name}-names-the-holder`, output.includes("holds this root"), diagnosis(update));
    // The point of the row: the daemon the split left serving is untouched, so no `down` running
    // beside this update could have found a member it planned as gone running again.
    check(
      `${name}-stops-no-daemon`,
      plain === splitPlain && livePidAlive(splitPlain) && memberState(live.ws, live.cotalHome, LOCKED_SPACE) === "gone",
      `${control} · plainAfter=${plain ?? "none"} alive=${livePidAlive(splitPlain)} state=${memberState(live.ws, live.cotalHome, LOCKED_SPACE)}`,
    );
    check(`${name}-the-hold-was-released`, hold.released, `releasedTheProductLock=${hold.released}`);
    if (!hold.released) return;

    // A declined root is declined once, not forever. The same entry point, the same folder, the
    // hold gone: this run has to repair it, and it is also what leaves the teardown a stack
    // `cotal down` can stop, since `down` refuses a split folder.
    const second = await live.update();
    const secondOut = stripAnsi(`${second.stdout}\n${second.stderr}`);
    live.notePids();
    const repaired = memberPid(live.ws, live.cotalHome, LOCKED_SPACE);
    const repairedPlain = pidfilePid(live.ws, LOCKED_SPACE, DELIVERY_PIDFILE);

    check(`${name}-the-next-update-exits-zero`, second.status === 0, diagnosis(second));
    check(`${name}-the-next-update-repairs-it`, secondOut.includes(repairLine(LOCKED_SPACE)), diagnosis(second));
    check(
      `${name}-the-next-update-record-follows-the-serving-daemon`,
      repaired !== undefined && repairedPlain !== undefined && repaired === repairedPlain && livePidAlive(repaired),
      `${control} · member=${repaired ?? "none"} plain=${repairedPlain ?? "none"} alive=${livePidAlive(repaired)}`,
    );
    check(`${name}-the-next-update-ends-the-old-plain-daemon`, !livePidAlive(splitPlain), `oldPlain=${splitPlain}`);
  } finally {
    const teardown = await live.close(failed() > failedBefore);
    check(`${name}-teardown`, teardown.ok, teardown.detail);
  }
}

const scratchRoot = mkdtempSync(join(tmpdir(), "cotal-split-stack-repair-"));
const sharedXdgHome = join(scratchRoot, "xdg");
mkdirSync(sharedXdgHome, { recursive: true, mode: 0o700 });
const distCli = join(resolve(dirname(fileURLToPath(import.meta.url)), "../../.."), "bin", "dist", "cotal.js");
try {
  for (const [cell, run] of [
    ["update-repairs-a-split-delivery-record", runRepairCell],
    ["update-is-silent-when-both-delivery-records-name-nothing-running", runQuietCell],
    ["update-declines-a-root-another-operation-holds", runLockedCell],
  ] as const) {
    try {
      await run(scratchRoot, sharedXdgHome, distCli);
    } catch (error) {
      check(`${cell}-cell`, false, `cell-threw:${oneLine(error instanceof Error ? error.message : String(error), 900)}`);
    }
  }
} finally {
  rmSync(scratchRoot, { recursive: true, force: true, maxRetries: 3 });
}

finish();
