/**
 * AN OBSERVATION, NOT A TEST: what `cotal update` does to a folder whose delivery member and
 * delivery pidfile name two different processes.
 *
 * A split stack is a folder whose controller stack journal has a delivery member whose process is
 * gone, while a plain delivery daemon recorded in the delivery pidfile under the same folder
 * serves. A release before the controller fence left folders in that state, and the cut that made
 * it does not run again: it stops at the version and custody of the Manager it already moved.
 *
 * SO THE STATE IS MADE HERE THE WAY THAT RELEASE MADE IT, with the two library calls its fence
 * made, in its order: `stopLocalProcess(DELIVERY_PROCESS, ctx)` on a stack `cotal up` started, then
 * the restore its fence ran, `ensureDelivery({ space, server, open: !spaceAuth })`. Nothing else
 * about those calls is changed, and no product source is touched.
 *
 * It asserts nothing about what `update` does next. It prints the split with the same keys the
 * first observation of this state printed, so the two runs can be laid side by side, then runs
 * `cotal update`, `cotal status`, `cotal up` and `cotal down` over the state and prints each
 * result as values. Every fact is one line starting with `OBS ` and a stable key.
 *
 * It exits non-zero only when the fixture did not reach the split state, or when its own teardown
 * left a process running.
 *
 * THE FIXTURE IS THE REAL CLI'S OWN STACK: `space create` plus `up -d --no-manager` starts the
 * broker and a real delivery member under the service controller. A stand-in Manager process and
 * its records follow, because the update's own census of local roots reads a live Manager record,
 * and `ensureDelivery` refuses to start a daemon beside a Manager with no delivery-aware marker.
 * The stand-in answers nothing on the mesh: the cut asks its Manager for a status, gets no reply
 * and moves on, which is the post-cut world this state lives in.
 *
 * PROCESSES ARE NAMED ONLY BY THE PIDS THE PRODUCT RECORDED: a journal member row, that member's
 * service instance record, and the manager and delivery pidfiles. Nothing here reads a process
 * command line, and nothing is signalled except by one of those exact pids.
 *
 * The six steps, in order: `split` the state itself, `update`, `status` both delivery surfaces,
 * `up`, `down`, and `teardown`. A step that throws prints `<step>.error` and the run carries on.
 * The lines the product's in-process calls write carry no `OBS ` prefix.
 *
 * Usage: pnpm exec tsx implementations/cli/smoke/split-stack-repair.observation.ts
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { mintLifecycleUid, newIdentity, type SpaceAuth } from "@cotal-ai/core";
import { freePort, killAndAwaitExit } from "@cotal-ai/smoke-kit";
import {
  authDir,
  BOUNDARY_CODES,
  createManagerInstanceIdentity,
  DELIVERY_PIDFILE,
  DELIVERY_PROCESS,
  loadSpaceAuth,
  localProcessPath,
  MANAGER_DELIVERY_AWARE_MARKER,
  MANAGER_PIDFILE,
  parsePid,
  readPidfile,
  USAGE_CODES,
  verifyIdentityPin,
  writePidPair,
} from "@cotal-ai/workspace";
import { stopLocalProcess } from "../src/lib/local-process-stop.js";
import { MANAGER_PROCESS } from "../src/lib/manager-proc.js";
import { instanceProjection, serviceInstances } from "../src/lib/service-instances.js";
import { readStackJournal, STACK_DEFINITION, type StackMember } from "../src/lib/stack-journal.js";

const SPACE = "split_repair_obs";
/** The deadline the teardown gives a signalled process to leave the process table. */
const GONE_POLL_MS = 250;
/** The six observation steps this script prints, in order. */
const STEP_COUNT = 6;

interface CliRun { status: number | null; stdout: string; stderr: string }

let printedLines = 0;
/** The recorded pids that were still running after the stack's own stop. */
let teardownLeft: number[] = [];

function obs(key: string, value: string | number | boolean): void {
  printedLines++;
  console.log(`OBS ${key}=${value}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

function stripAnsi(text: string): string {
  return text.replace(/\u001B\[[0-9;]*[A-Za-z]/g, "");
}

/** One short value: no colour, no line breaks, bounded length. */
function clip(text: string, max = 160): string {
  const flat = stripAnsi(text).trim().replace(/\s+/g, " ");
  return flat.length === 0 ? "none" : flat.slice(0, max);
}

// ---------------------------------------------------------------------------------------------
// The fixture, trimmed from implementations/cli/smoke/status-row-after-cutover.observation.ts,
// which exports nothing and runs its whole script on import. The stand-in Manager's mesh endpoint
// is gone with it: this observation wants a cut that finds nothing to move.
// ---------------------------------------------------------------------------------------------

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

/** `ensureDelivery` resolves its root and its space from the working directory, so the fixture's
 *  folder and home are held for the whole call rather than only while the promise is made. */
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

/** How the plain daemon is started, printed so the run says which route made the state. */
const PLAIN_START_ROUTE = "ensureDelivery with process.argv[1] = bin/dist/cotal.js";

/**
 * Start the plain delivery daemon the way the earlier release's fence restored it: the same
 * `ensureDelivery({ space, server, open })` call, with the same arguments.
 *
 * That call re-execs the CLI's own entry for the daemon it starts and refuses to re-exec anything
 * else, and under `tsx` the running entry is this file. So the built entry this fixture already
 * drives goes on `process.argv[1]` first and the call is reached through a dynamic import, which
 * is the route implementations/cli/smoke/delivery-explicit-space.smoke.ts takes to the same
 * module. The daemon that results is the ordinary detached one: it writes its own pid and pin into
 * `.cotal/delivery.<spaceKey>.pid`, which is the record the old fence's restore produced. Nothing
 * here writes a pidfile or a pin.
 */
async function startPlainDelivery(
  ws: string,
  cotalHome: string,
  space: string,
  server: string,
  open: boolean,
  distCli: string,
): Promise<{ running: boolean; pid?: number }> {
  const previousEntry = process.argv[1];
  process.argv[1] = distCli;
  try {
    const { ensureDelivery } = await import("../src/lib/delivery-proc.js");
    return await inFolder(ws, cotalHome, () => ensureDelivery({ space, server, open }));
  } finally {
    process.argv[1] = previousEntry;
  }
}

interface ControllerStackFixture {
  readonly ws: string;
  readonly cotalHome: string;
  readonly server: string;
  readonly deliveryPid: number;
  readonly open: boolean;
  /** The `up` the fixture started this stack with, flags included, for the step that repeats it. */
  readonly upArgs: readonly string[];
  readonly cli: (args: readonly string[], timeoutMs?: number) => Promise<CliRun>;
  /** Stops the stand-in process this fixture started outside the product. The stack's own stop is
   *  the teardown step's. */
  readonly release: () => Promise<void>;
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
  const tail = (r: CliRun) => `${r.stdout}\n${r.stderr}`.trim().replace(/\s+/g, " ").slice(-220);
  const upArgs = ["up", "-d", "--no-manager", "--server", server, "--space", space];

  let standin: ChildProcess | undefined;
  const release = async (): Promise<void> => {
    if (standin) await killAndAwaitExit(standin, "SIGTERM", 3_000).catch(() => {});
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

    return { ws, cotalHome, server, deliveryPid, open: !auth, upArgs, cli, release };
  } catch (error) {
    await release();
    await cli(["down", "--yes", "--space", space], 120_000).catch(() => undefined);
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------
// Readers: the records and the two status surfaces, as values.
// ---------------------------------------------------------------------------------------------

/** One pidfile's recorded pid, by the path the product resolves for that record. */
function pidfilePid(ws: string, space: string, template: string): number | undefined {
  try {
    const raw = readPidfile(localProcessPath(template, { root: ws, space }));
    return raw === undefined ? undefined : parsePid(raw);
  } catch {
    return undefined; // an ambiguous or unreadable record names no pid
  }
}

/** The identity pin verdict of one pidfile, as `verifyIdentityPin` reports its kind. */
function pidfilePin(ws: string, space: string, template: string): string {
  try {
    return verifyIdentityPin(localProcessPath(template, { root: ws, space })).kind;
  } catch {
    return "unreadable";
  }
}

interface DeliveryMemberFacts {
  /** The member's recorded state on the journal row. */
  readonly state: string;
  /** How the product observes that instance's process. */
  readonly observed: string;
  /** The pid of the service instance record the member names, else the journal row's own. */
  readonly pid: number | undefined;
}

/** The journal's delivery member and the service instance record it names, as values. */
function deliveryMemberFacts(ws: string, cotalHome: string, space: string): DeliveryMemberFacts {
  return withCotalHome(cotalHome, () => {
    let found: StackMember | undefined;
    try {
      const journal = readStackJournal(ws)?.journal;
      found = journal?.space === space ? journal.members.find((row) => row.role === "delivery") : undefined;
    } catch {
      return { state: "unreadable-journal", observed: "unreadable-journal", pid: undefined };
    }
    const row = found;
    if (row === undefined) return { state: "no-member", observed: "no-member", pid: undefined };
    const instanceId = row.instanceId;
    if (instanceId === null) return { state: row.state, observed: "no-instance-id", pid: undefined };
    try {
      const instance = serviceInstances(space, STACK_DEFINITION.delivery).find((item) => item.name === instanceId);
      if (instance === undefined) return { state: row.state, observed: "no-instance", pid: row.process?.pid };
      const projection = instanceProjection(instance);
      return { state: row.state, observed: projection.observedProcess, pid: projection.pid ?? row.process?.pid };
    } catch {
      return { state: row.state, observed: "unreadable-instance", pid: row.process?.pid };
    }
  });
}

/** Every pid this stack has recorded, by the record that holds it. Collected as the run goes, so
 *  the teardown can report on a record a later command removed. */
const recordedPids = new Map<number, string>();

function notePids(ws: string, cotalHome: string, space: string): void {
  withCotalHome(cotalHome, () => {
    try {
      const journal = readStackJournal(ws)?.journal;
      if (journal?.space === space) {
        for (const row of journal.members) {
          if (row.process?.pid !== undefined) recordedPids.set(row.process.pid, row.role);
          const instanceId = row.instanceId;
          if (instanceId === null) continue;
          const instance = serviceInstances(space, STACK_DEFINITION[row.role]).find((item) => item.name === instanceId);
          const pid = instance === undefined ? null : instanceProjection(instance).pid;
          if (pid !== null) recordedPids.set(pid, `${row.role}-instance`);
        }
      }
    } catch { /* an unreadable journal adds no pid */ }
    for (const [template, role] of [[MANAGER_PIDFILE, "manager-record"], [DELIVERY_PIDFILE, "delivery-record"]] as const) {
      const pid = pidfilePid(ws, space, template);
      if (pid !== undefined) recordedPids.set(pid, role);
    }
  });
}

/** The `--components` delivery record, heading line plus the wrapped fact lines beneath it. */
function componentsDeliveryBlock(text: string): string[] | null {
  const lines = stripAnsi(text).split("\n");
  const head = lines.findIndex((line) => /^ {2}delivery\s/.test(line));
  if (head === -1) return null;
  const block = [lines[head]!];
  for (let i = head + 1; i < lines.length && /^ {4}\S/.test(lines[i]!); i++) block.push(lines[i]!);
  return block;
}

function bareResponderRow(text: string): string | null {
  return stripAnsi(text).split("\n").find((line) => line.includes("Delivery responder")) ?? null;
}

/** The error vocabulary a classified report prints in its `Code` field. */
const ERROR_CODES: readonly string[] = [...USAGE_CODES, ...BOUNDARY_CODES, "OPERATION_UNKNOWN", "OPERATION_PARTIAL", "OPERATION_FAILED"];
/** The section titles a classified report opens with, one per outcome. */
const REPORT_TITLES: readonly string[] = ["Request refused", "Request failed", "Outcome unconfirmed", "Partly completed"];

/** The classified report a command writes when it does not succeed: its error code, and its
 *  message as one short value. Both read `none` for a run that printed no such report. */
function refusalFacts(run: CliRun): { code: string; message: string } {
  const clean = stripAnsi(`${run.stdout}\n${run.stderr}`);
  const lines = clean.split("\n");
  const field = clean.match(/^\s*Code:\s+([A-Z_]+)\s*$/m)?.[1];
  const scanned = ERROR_CODES.filter((code) => clean.includes(code)).sort((a, b) => clean.indexOf(a) - clean.indexOf(b))[0];
  const head = lines.findIndex((line) => REPORT_TITLES.includes(line.trim()));
  const body: string[] = [];
  for (let i = head + 1; head !== -1 && i < lines.length && !/^\s*Outcome:\s/.test(lines[i]!); i++) body.push(lines[i]!);
  return { code: field ?? scanned ?? "none", message: clip(body.join(" ")) };
}

/** One recorded process the teardown found still running, ended by that exact recorded pid. */
async function endRecordedProcess(pid: number): Promise<string> {
  if (!livePidAlive(pid)) return "stopped";
  try { process.kill(pid, "SIGTERM"); } catch { return "stopped"; }
  for (let i = 0; i < 40 && livePidAlive(pid); i++) await sleep(GONE_POLL_MS);
  if (!livePidAlive(pid)) return "sigterm-ended-it";
  try { process.kill(pid, "SIGKILL"); } catch { /* raced to exit */ }
  for (let i = 0; i < 20 && livePidAlive(pid); i++) await sleep(GONE_POLL_MS);
  return livePidAlive(pid) ? "survived-sigkill" : "sigkill-ended-it";
}

// ---------------------------------------------------------------------------------------------
// The observation itself.
// ---------------------------------------------------------------------------------------------

const stepsPrinted = new Set<string>();

/** One step: its lines, or the first line of whatever it threw. A step that threw still counts as
 *  printed, and the run continues to the next one. */
async function step(label: string, run: () => Promise<void>): Promise<void> {
  const before = printedLines;
  try {
    await run();
  } catch (error) {
    obs(`${label}.error`, clip(error instanceof Error ? error.message : String(error)));
  }
  if (printedLines > before) stepsPrinted.add(label);
}

/** Returns whether the fixture reached the split state. */
async function observe(scratchRoot: string, sharedXdgHome: string): Promise<boolean> {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  const distCli = join(repoRoot, "bin", "dist", "cotal.js");

  let live: ControllerStackFixture;
  try {
    live = await openControllerStack(scratchRoot, "split-repair", SPACE, distCli, sharedXdgHome);
  } catch (error) {
    obs("fixture.notReached", clip(error instanceof Error ? error.message : String(error)));
    obs("split.reached", false);
    return false;
  }

  const plainEnv = sandboxedCliEnv(live.cotalHome, sharedXdgHome);
  const statusRun = (args: readonly string[]): Promise<CliRun> =>
    runCliAsync([distCli, "status", ...args, "--space", SPACE], { cwd: live.ws, env: plainEnv, timeoutMs: 60_000 });

  // What each step leaves for the ones after it. The steps run inside callbacks, so this is a
  // record rather than three closure variables.
  const found: { split: boolean; pidfilePid: number | undefined } = { split: false, pidfilePid: undefined };

  try {
    notePids(live.ws, live.cotalHome, SPACE);
    obs("fixture.deliveryPidFromUp", live.deliveryPid);

    // 1. The split state, made with the two library calls the earlier release's fence made.
    await step("split", async () => {
      const stopped = await inFolder(live.ws, live.cotalHome, () => stopLocalProcess(DELIVERY_PROCESS, { root: live.ws, space: SPACE }));
      obs("fixture.fence.stopReturned", stopped);
      obs("split.plainStart.route", PLAIN_START_ROUTE);
      const restored = await startPlainDelivery(live.ws, live.cotalHome, SPACE, live.server, live.open, distCli);
      obs("fixture.fence.restoreRunning", restored.running === true);
      obs("fixture.fence.restorePid", restored.pid ?? "none");
      notePids(live.ws, live.cotalHome, SPACE);

      const member = deliveryMemberFacts(live.ws, live.cotalHome, SPACE);
      found.pidfilePid = withCotalHome(live.cotalHome, () => pidfilePid(live.ws, SPACE, DELIVERY_PIDFILE));
      found.split = member.pid !== undefined && !livePidAlive(member.pid)
        && found.pidfilePid !== undefined && livePidAlive(found.pidfilePid)
        && found.pidfilePid !== member.pid;
      obs("split.member.state", member.state);
      obs("split.member.pid", member.pid ?? "none");
      obs("split.member.process", livePidAlive(member.pid) ? "running" : "gone");
      obs("split.instance.observed", member.observed);
      obs("split.pidfile.pid", found.pidfilePid ?? "none");
      obs("split.pidfile.equalsMember", found.pidfilePid !== undefined && found.pidfilePid === member.pid);
      obs("split.pidfile.pin", withCotalHome(live.cotalHome, () => pidfilePin(live.ws, SPACE, DELIVERY_PIDFILE)));
      obs("split.pidfile.process", livePidAlive(found.pidfilePid) ? "running" : "gone");
      obs("split.reached", found.split);
    });

    if (found.split) {
      // 2. The update, over the split state.
      await step("update", async () => {
        const run = await runCliAsync([distCli, "update", "--space", SPACE], {
          cwd: live.ws,
          env: sandboxedCliEnv(live.cotalHome, sharedXdgHome, { COTAL_ALLOW_CHECKOUT_SEED: "1" }),
          timeoutMs: 300_000,
        });
        obs("update.exit", String(run.status));
        const spoken = stripAnsi(`${run.stdout}\n${run.stderr}`).split("\n").filter((line) => /delivery/i.test(line));
        obs("update.deliveryLines", spoken.length);
        for (const [index, line] of spoken.slice(0, 8).entries()) obs(`update.deliveryLine.${index + 1}`, clip(line));
        notePids(live.ws, live.cotalHome, SPACE);
        const member = deliveryMemberFacts(live.ws, live.cotalHome, SPACE);
        const pidfile = withCotalHome(live.cotalHome, () => pidfilePid(live.ws, SPACE, DELIVERY_PIDFILE));
        obs("update.member.pid", member.pid ?? "none");
        obs("update.member.process", livePidAlive(member.pid) ? "running" : "gone");
        obs("update.instance.observed", member.observed);
        obs("update.pidfile.pid", pidfile ?? "none");
        obs("update.pidfileEqualsMember", pidfile !== undefined && pidfile === member.pid);
        obs("update.oldPlainDaemonGone", !livePidAlive(found.pidfilePid));
      });

      // 3. Both delivery surfaces after the update.
      await step("status", async () => {
        const bare = await statusRun([]);
        obs("status.bare.exit", String(bare.status));
        obs("status.bare.row", clip(bareResponderRow(`${bare.stdout}\n${bare.stderr}`) ?? ""));
        const components = await statusRun(["--components"]);
        obs("status.components.exit", String(components.status));
        obs("status.components.row", clip((componentsDeliveryBlock(`${components.stdout}\n${components.stderr}`) ?? []).join(" ")));
      });

      // 4. The same `up` the fixture started this stack with.
      await step("up", async () => {
        const run = await live.cli(live.upArgs);
        obs("up.exit", String(run.status));
        obs("up.refusalCode", refusalFacts(run).code);
        notePids(live.ws, live.cotalHome, SPACE);
      });

      // 5. A whole-stack stop.
      await step("down", async () => {
        const run = await live.cli(["down", "--yes", "--space", SPACE], 120_000);
        obs("down.exit", String(run.status));
        obs("down.refusalCode", refusalFacts(run).code);
        notePids(live.ws, live.cotalHome, SPACE);
      });
    }

    return found.split;
  } finally {
    // 6. The teardown. It always runs, it stops the stand-in Manager record through the product's
    // own local stop, and it reports every recorded pid that outlived the stack's own stop.
    await step("teardown", async () => {
      obs("teardown.managerStopped", await stopReplacementManager(live.ws, live.cotalHome, SPACE).catch(() => false));
      await live.release();
      notePids(live.ws, live.cotalHome, SPACE);
      const run = await live.cli(["down", "--yes", "--space", SPACE], 120_000).catch((error: unknown) => {
        obs("teardown.down.threw", clip(error instanceof Error ? error.message : String(error)));
        return undefined;
      });
      obs("teardown.down.exit", run === undefined ? "threw" : String(run.status));
      if (run !== undefined) obs("teardown.down.refusalCode", refusalFacts(run).code);
      obs("teardown.recordedPids", recordedPids.size);
      obs("teardown.pids", recordedPids.size === 0 ? "none" : [...recordedPids].map(([pid, role]) => `${role}:${pid}:${livePidAlive(pid) ? "running" : "gone"}`).join(","));
      const left = [...recordedPids].filter(([pid]) => livePidAlive(pid));
      obs("teardown.left", left.length === 0 ? "none" : left.map(([pid, role]) => `${role}:${pid}`).join(","));
      // A pid this stack recorded and the stack's own stop left running is ended here, by that
      // exact recorded pid, so the run leaves no process behind. The exit status still reports it.
      const ended: string[] = [];
      for (const [pid, role] of left) ended.push(`${role}:${pid}:${await endRecordedProcess(pid)}`);
      obs("teardown.ended", ended.length === 0 ? "none" : ended.join(","));
      teardownLeft = left.map(([pid]) => pid);
    });
  }
}

/** The product's own local stop for the stand-in Manager record, with the fixture's `COTAL_HOME`
 *  set for the whole call rather than only while the promise is made. */
async function stopReplacementManager(ws: string, cotalHome: string, space: string): Promise<boolean> {
  const prevHome = process.env.COTAL_HOME;
  process.env.COTAL_HOME = cotalHome;
  try {
    return await stopLocalProcess(MANAGER_PROCESS, { root: ws, space });
  } finally {
    if (prevHome === undefined) delete process.env.COTAL_HOME;
    else process.env.COTAL_HOME = prevHome;
  }
}

const scratchRoot = mkdtempSync(join(tmpdir(), "cotal-split-repair-obs-"));
const sharedXdgHome = join(scratchRoot, "xdg");
mkdirSync(sharedXdgHome, { recursive: true, mode: 0o700 });
let reached = false;
try {
  reached = await observe(scratchRoot, sharedXdgHome);
} catch (error) {
  obs("observation.threw", clip(error instanceof Error ? error.message : String(error)));
} finally {
  rmSync(scratchRoot, { recursive: true, force: true, maxRetries: 3 });
}
console.log(`OBS done reached=${reached} steps=${stepsPrinted.size}/${STEP_COUNT}`);
process.exitCode = reached && teardownLeft.length === 0 ? 0 : 1;
