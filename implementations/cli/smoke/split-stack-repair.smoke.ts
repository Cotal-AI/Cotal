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
 * `ensureDelivery({ space, server, open: !spaceAuth })`. A stand-in Manager process and its records
 * follow, because the update's census of local roots reads a live Manager record, and
 * `ensureDelivery` refuses to start a daemon beside a Manager with no delivery-aware marker. The
 * stand-in answers nothing on the mesh, so the cut asks it for a status, gets no reply and moves
 * on, which is the post-cut world this state lives in.
 *
 * THE CONTROLS ARE IN THE CELLS. The repair cell requires the split state before it grades the
 * update, so a green cell cannot come from a folder that was never split. The second cell runs the
 * same `cotal update` over a healthy stack and requires it to say nothing and change no pid, so a
 * repair that fires on every folder fails here.
 *
 * EACH CELL STOPS THE STACK IT STARTED AND PROVES IT. The teardown reads every pid the stack
 * recorded, from the journal member row and the member's instance record, never from a program
 * name or an argument pattern, and fails its own cell when one outlives the stop.
 *
 * NOT COVERED HERE: the path where the plain daemon stops and the member start then fails. No
 * entry point reaches it without changing product code or planting a record the product never
 * writes, so the restore it runs is unproven by this suite.
 *
 * ALSO NOT COVERED: the member states between the two cells. The repair fires only on a member the
 * product observes `gone`, and `running` is the one other state this fixture reaches through a real
 * entry point, which the healthy cell grades. Reaching `foreign-pid` needs the member's pid reused
 * by a live process, `unreadable` needs a process with no readable creation pin, `foreign-host` and
 * `previous-boot` need another machine or another boot, `unresolved-launch` needs a start
 * interrupted inside its readiness wait, and `members-running` is Windows only. None is reachable
 * here without planting a record the product never writes, so none is planted and none is graded.
 *
 * Usage: pnpm smoke:split-stack-repair
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { mintLifecycleUid, newIdentity, type SpaceAuth } from "@cotal-ai/core";
import { createSuite, freePort, killAndAwaitExit } from "@cotal-ai/smoke-kit";
import {
  authDir,
  createManagerInstanceIdentity,
  DELIVERY_PIDFILE,
  DELIVERY_PROCESS,
  loadSpaceAuth,
  localProcessPath,
  MANAGER_DELIVERY_AWARE_MARKER,
  MANAGER_PIDFILE,
  parsePid,
  readPidfile,
  writePidPair,
} from "@cotal-ai/workspace";
import { stopLocalProcess } from "../src/lib/local-process-stop.js";
import { MANAGER_PROCESS } from "../src/lib/manager-proc.js";
import { instanceProjection, observeServiceProcess, serviceInstances, type ServiceProcessState } from "../src/lib/service-instances.js";
import { readStackJournal, STACK_DEFINITION } from "../src/lib/stack-journal.js";

const { check, finish } = createSuite();

/** The line the repair prints for the folder it put back. */
const repairLine = (space: string) => `repaired the delivery record of ${space}`;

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
  /** Stop the stand-in Manager record through the product's own local stop. A live legacy manager
   *  record refuses a whole-stack stop, and the stand-in is fixture scaffolding, not the subject. */
  readonly stopStandinRecord: () => Promise<boolean>;
  readonly close: () => Promise<TeardownVerdict>;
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
  const upArgs = ["up", "-d", "--no-manager", "--server", server, "--space", space];

  let standin: ChildProcess | undefined;
  let standinStopped = false;
  const stopStandinRecord = async (): Promise<boolean> => {
    standinStopped = await inFolder(ws, cotalHome, () => stopLocalProcess(MANAGER_PROCESS, { root: ws, space })).catch(() => false);
    return standinStopped;
  };

  const recorded = new Map<number, string>();
  const notePids = (): void => {
    for (const row of recordedMemberPids(ws, cotalHome, space)) recorded.set(row.pid, row.role);
    for (const [template, role] of [[MANAGER_PIDFILE, "manager-record"], [DELIVERY_PIDFILE, "delivery-record"]] as const) {
      const pid = pidfilePid(ws, space, template);
      if (pid !== undefined && !recorded.has(pid)) recorded.set(pid, role);
    }
  };

  const close = async (): Promise<TeardownVerdict> => {
    if (!standinStopped) await stopStandinRecord();
    if (standin) await killAndAwaitExit(standin, "SIGTERM", 3_000).catch(() => {});
    notePids();
    let down: CliRun | undefined;
    let threw: string | undefined;
    try { down = await cli(["down", "--yes", "--space", space], 120_000); }
    catch (error) { threw = error instanceof Error ? error.message : String(error); }
    const left: string[] = [];
    for (const [pid, role] of recorded) {
      const ended = await endRecordedProcess(pid);
      if (ended !== "stopped") left.push(`${role}:${pid}:${ended}`);
    }
    const detail = `space=${space} down=${down ? String(down.status) : `threw:${oneLine(threw ?? "", 120)}`} recordedPids=${recorded.size} left=${left.length ? left.join(",") : "none"}`;
    return { ok: left.length === 0, detail };
  };

  try {
    const created = await cli(["space", "create", space]);
    if (created.status !== 0) throw new Error(`space-create-refused:${tail(created)}`);
    const up = await cli(upArgs);
    if (up.status !== 0) throw new Error(`no-manager-up-refused:${tail(up)}`);
    const deliveryPid = pidfilePid(ws, space, DELIVERY_PIDFILE);
    if (deliveryPid === undefined || !livePidAlive(deliveryPid)) throw new Error(`no-manager-up-recorded-no-delivery:${tail(up)}`);

    const auth = withCotalHome(cotalHome, (): SpaceAuth | undefined => loadSpaceAuth(authDir(ws), space));
    if (!auth) throw new Error("space-auth-written-by-up-not-readable");

    withCotalHome(cotalHome, () => {
      // The update's census of local roots reads this identity record for the Manager's instance,
      // and refuses the whole census when a registered root has none.
      createManagerInstanceIdentity(ws, space, () => ({ instanceId: mintLifecycleUid(), serveIdentity: newIdentity() }));
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", distCli, "__daemon-manager", "--space", space, "--server", server], { cwd: ws, stdio: "ignore" });
      standin = child;
      if (!child.pid) throw new Error("standin-no-pid");
      writePidPair(localProcessPath(MANAGER_PIDFILE, { root: ws, space }), child.pid);
      // The record's sibling: this stand-in stands in for a Manager of this build, which does not
      // host Plane 3. Without it `ensureDelivery` reads the record as a pre-delivery-aware Manager
      // and refuses to start the daemon, which is a refusal the product keeps.
      writeFileSync(localProcessPath(MANAGER_DELIVERY_AWARE_MARKER, { root: ws, space }), String(child.pid), { mode: 0o600 });
    });

    const update = async (): Promise<CliRun> => await runCliAsync([distCli, "update", "--space", space], {
      cwd: ws,
      env: sandboxedCliEnv(cotalHome, sharedXdgHome, { COTAL_ALLOW_CHECKOUT_SEED: "1" }),
      timeoutMs: 300_000,
    });

    notePids();
    return { ws, cotalHome, server, deliveryPid, open: !auth, upArgs, cli, update, notePids, stopStandinRecord, close };
  } catch (error) {
    const verdict = await close();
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
  await inFolder(live.ws, live.cotalHome, () => stopLocalProcess(DELIVERY_PROCESS, { root: live.ws, space }));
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
const HEALTHY_SPACE = "repair_healthy_cell";

async function runRepairCell(scratchRoot: string, sharedXdgHome: string, distCli: string): Promise<void> {
  const name = "update-repairs-a-split-delivery-record";
  let live: ControllerStackFixture;
  try {
    live = await openControllerStack(scratchRoot, "repair-split", REPAIR_SPACE, distCli, sharedXdgHome);
  } catch (error) {
    check(name, false, `fixture-stack-did-not-come-up:${oneLine(error instanceof Error ? error.message : String(error))}`);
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

    check(`${name}-update-exit`, update.status === 0, `${control} · exit=${String(update.status)} · out=${oneLine(output)}`);
    check(`${name}-update-says-so`, output.includes(repairLine(REPAIR_SPACE)), `out=${oneLine(output)}`);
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

    // The stand-in Manager record is fixture scaffolding, and a live legacy manager record refuses
    // a whole-stack stop whatever the delivery record says. It goes before the two stack commands.
    await live.stopStandinRecord();
    const up = await live.cli(live.upArgs);
    check(`${name}-up-exits-zero`, up.status === 0, `exit=${String(up.status)} · out=${oneLine(`${up.stdout}\n${up.stderr}`)}`);
    const down = await live.cli(["down", "--yes", "--space", REPAIR_SPACE], 120_000);
    check(`${name}-down-exits-zero`, down.status === 0, `exit=${String(down.status)} · out=${oneLine(`${down.stdout}\n${down.stderr}`)}`);
  } finally {
    const teardown = await live.close();
    check(`${name}-teardown`, teardown.ok, teardown.detail);
  }
}

async function runHealthyCell(scratchRoot: string, sharedXdgHome: string, distCli: string): Promise<void> {
  const name = "update-leaves-a-healthy-delivery-record-alone";
  let live: ControllerStackFixture;
  try {
    live = await openControllerStack(scratchRoot, "repair-healthy", HEALTHY_SPACE, distCli, sharedXdgHome);
  } catch (error) {
    check(name, false, `fixture-stack-did-not-come-up:${oneLine(error instanceof Error ? error.message : String(error))}`);
    return;
  }

  try {
    const before = memberPid(live.ws, live.cotalHome, HEALTHY_SPACE);
    const beforeState = memberState(live.ws, live.cotalHome, HEALTHY_SPACE);
    const beforePlain = pidfilePid(live.ws, HEALTHY_SPACE, DELIVERY_PIDFILE);
    const control = `member=${before ?? "none"} state=${beforeState} plain=${beforePlain ?? "none"}`;
    if (before === undefined || before !== beforePlain || !livePidAlive(before)) {
      check(name, false, `the-control-stack-was-not-healthy · ${control}`);
      return;
    }

    const update = await live.update();
    const output = stripAnsi(`${update.stdout}\n${update.stderr}`);
    live.notePids();
    const after = memberPid(live.ws, live.cotalHome, HEALTHY_SPACE);
    const afterState = memberState(live.ws, live.cotalHome, HEALTHY_SPACE);
    const afterPlain = pidfilePid(live.ws, HEALTHY_SPACE, DELIVERY_PIDFILE);
    check(`${name}-update-exit`, update.status === 0, `${control} · exit=${String(update.status)} · out=${oneLine(output)}`);
    check(`${name}-says-nothing`, !output.includes(repairLine(HEALTHY_SPACE)), `out=${oneLine(output)}`);
    // The row the narrowed test binds: this member is not gone while a plain record stands beside
    // it naming its own process, and the update neither stops that daemon nor rewrites the record.
    check(
      `${name}-leaves-a-member-that-is-not-gone`,
      beforeState === "running" && afterState === "running",
      `${control} · afterState=${afterState}`,
    );
    check(
      `${name}-keeps-its-delivery-pid`,
      after === before && afterPlain === beforePlain && livePidAlive(after),
      `${control} · after=${after ?? "none"} afterPlain=${afterPlain ?? "none"} alive=${livePidAlive(after)}`,
    );
  } finally {
    const teardown = await live.close();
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
    ["update-leaves-a-healthy-delivery-record-alone", runHealthyCell],
  ] as const) {
    try {
      await run(scratchRoot, sharedXdgHome, distCli);
    } catch (error) {
      check(`${cell}-cell`, false, `cell-threw:${oneLine(error instanceof Error ? error.message : String(error))}`);
    }
  }
} finally {
  rmSync(scratchRoot, { recursive: true, force: true, maxRetries: 3 });
}

finish();
