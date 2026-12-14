/**
 * A Claude Code turn that ends in a provider error publishes the same record of the turn that a
 * finished turn publishes, with the error as its end, whether the error comes at once or later.
 *
 * WHY TWO ARMS. A failed turn is closed by the StopFailure hook, which takes the transcript's end at
 * that moment and reads the transcript once. Claude Code writes the prompt's line to its transcript on a
 * timer, so an error that arrives before the line is on disk is closed against a transcript that does
 * not hold the turn yet, and the close is dropped. The same code publishes the turn when the line is
 * already there. So the cell does not rely on luck: the scripted provider holds its error answer and
 * the suite releases it, at two moments.
 *  - released at once, as soon as the request is in. The line may or may not be on disk, and the suite
 *    reads the transcript at the moment of release to say which;
 *  - released after the prompt's line is seen on disk, so the transcript holds the turn.
 * Each arm sends the same turn a fixed number of times to one seat and prints how many published their
 * run start, the user's text and a run error out of how many ran. The fix is graded on every
 * repetition publishing. The first arm passes only if the line was not yet on disk in at least one
 * repetition, so a pass is never a run in which the race had no room to happen; otherwise the cell is
 * NOT REACHED.
 *
 * TWO MORE ARMS, last, for a provider that refuses the connection. In the first the seat is launched while
 * the scripted provider is up and the listener is then closed; in the second the listener is closed before
 * the seat is launched, so the seat starts against an address that already refuses. Each checks the address
 * refuses a connection before it sends one turn. Two cells per arm: while the turn is still open, within a fixed wait, its
 * run start and the user's text are published; and once the turn has ended, a run error is published. The
 * second is NOT REACHED when the turn has not ended within its wait, because a client may retry a refused
 * connection for a long time, and then the first cell is the one that says whether the page stays empty.
 *
 * A real Claude Code is launched as a seat by a real Manager on a private mesh, with the live
 * conformance suite's scripted provider as its model, and the owner sends each turn through the seat's
 * agent endpoint, which is how Cloud and the ACP bridge send one. A control seat whose turn ends
 * normally must hold a run start and a run finish.
 *
 * The fixture is the live conformance suite's (live-conformance.live.ts). `claude-command-mod` runs
 * `claude plugin test`, which has no model and no seat, so it cannot send a turn or read a frame.
 * `live-fork-host` types into a terminal with events off and reads no frame.
 *
 * It runs only where a Claude Code program and a nats-server are on PATH, and prints a skip with its
 * reason elsewhere. A cell whose question was not put to the code prints NOT REACHED with a fixed
 * reason, counts as neither passed nor failed, and makes the suite exit 1. Every printed line is a fixed
 * label or a number this file counted: nothing a child process printed.
 *
 * Run: pnpm smoke:error-turn-publishes
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { assertSmokeSandboxDown, emitSentinel, freePort, makeSeatRoot, recordSmokeSandbox, skipSuite } from "@cotal-ai/smoke-kit";
import type { Mesh, SeatFrame, SeatRef, SeatRow } from "../src/owner-session/index.js";
import { claude } from "./live-conformance/harnesses.js";
import { startMockProvider } from "./live-conformance/mock-provider.js";

if (process.platform === "win32") skipSuite("Claude Code seats run on Linux and macOS");
const versionOf = (program: string) => spawnSync(program, ["--version"], { encoding: "utf8", timeout: 20_000 });
const claudeVersion = versionOf("claude");
if (claudeVersion.status !== 0) skipSuite("no Claude Code program is on PATH");
if (versionOf("nats-server").status !== 0) skipSuite("no nats-server program is on PATH");

const REPO = resolve(import.meta.dirname, "..", "..", "..");
const CLI = join(REPO, "bin", "dist", "cotal.js");
/** Repetitions of the error turn in each arm. */
const REPS = 5;
const TURN_MS = 60_000;
const JOIN_MS = 120_000;
const ARRIVE_MS = 30_000;
const DISK_MS = 20_000;
/** How long a released error is given to publish before the repetition is graded. */
const SETTLE_MS = 6_000;
const IDLE_MS = 30_000;
/** How long after the refused-connection turn is sent its run start and the user's text are given to appear. */
const EARLY_MS = 30_000;
/** How long that turn is given to end, counted after the first wait. */
const END_MS = 150_000;
/** Cells this suite always counts: three for the control seat, two for each of the two error arms, two for each of the two refused-connection arms. */
const EXPECTED_CELLS = 11;

let passed = 0, failed = 0, unreached = 0;
const cell = (name: string, ok: boolean): void => {
  if (ok) { passed++; console.log(`  ✓ ${name}`); } else { failed++; console.log(`  ✗ FAIL: ${name}`); }
};
const notReached = (name: string, why: string): void => { unreached++; console.log(`  NOT REACHED ${name}: ${why}`); };
const yes = (value: boolean): string => (value ? "yes" : "no");
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
const until = async (read: () => boolean, ms: number): Promise<boolean> => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (read()) return true;
  return read();
};

if (!existsSync(CLI)) {
  console.log("  ✗ FAIL: the cotal program is not built");
  process.exit(1);
}
// Only the digits of Claude Code's own version line are printed, never the line.
const shown = /^(\d+\.\d+\.\d+) \(Claude Code\)/.exec(String(claudeVersion.stdout).trim())?.[1];
console.log(`  claude-code-version=${shown ?? "unreadable"}`);

const scratch = mkdtempSync(join(tmpdir(), "cotal-error-turn-"));
const seatTmp = makeSeatRoot("cet-");
const home = join(scratch, "home");
const config = join(scratch, "config");
const cotalHome = join(scratch, "cotal");
const root = join(scratch, "project");
const cwd = join(root, "claude");
for (const folder of [home, config, cotalHome, root, cwd]) mkdirSync(folder, { recursive: true });

const provider = await startMockProvider(["mock-model"]);
const setup = claude(provider).setup({ home, config, cwd }, provider);
mkdirSync(join(config, "cotal"), { recursive: true });
writeFileSync(join(config, "cotal", "config.json"), JSON.stringify({ spawn: { env: Object.keys(setup.env) } }));

const port = await freePort();
const server = `nats://127.0.0.1:${port}`;
const space = `errturn${process.pid}`;
const env: NodeJS.ProcessEnv = { ...process.env };
for (const key of Object.keys(env)) if (key.startsWith("COTAL_")) delete env[key];
Object.assign(env, setup.env, {
  HOME: home, XDG_CONFIG_HOME: config, COTAL_HOME: cotalHome, TMPDIR: seatTmp,
  COTAL_ALLOW_CHECKOUT_SEED: "1", COTAL_NO_UPDATE_CHECK: "1", COTAL_SKIP_ASSIST: "1", DO_NOT_TRACK: "1",
  PATH: [process.env.PATH].filter(Boolean).join(delimiter),
});
const cotal = (args: string[]) => spawnSync(process.execPath, [CLI, ...args], { cwd: root, env, encoding: "utf8", timeout: 240_000 });
const anchor = recordSmokeSandbox({ root, cotalHome, xdgConfigHome: config });
writeFileSync(join(root, "mesh.yaml"), `apiVersion: cotal/v1\nkind: Mesh\nspace: ${space}\nbroker: { servers: "${server}" }\nchannels:\n  general: { description: Error turn. }\n`);
mkdirSync(join(root, ".cotal", "agents"), { recursive: true });
writeFileSync(join(root, ".cotal", "agents", "default.md"), "---\nname: default\n---\nYou are a test seat. Follow the owner's instructions exactly.\n");

const events = (frames: readonly SeatFrame[]) => frames.filter((f) => f.plane === "events").flatMap((f) => [...f.events]);
const holds = (frames: readonly SeatFrame[], type: string): boolean => events(frames).some((e) => e.type === type);
const providerSaw = (token: string): boolean => provider.requests().some((r) => r.last.includes(token));

/** The run a prompt token opened, and whether it published its start, its user text and its error. A run is found by the user's
 *  text, so a turn whose run never published is told from one whose run published without its end. */
function publishedOf(frames: readonly SeatFrame[], token: string): { text: boolean; started: boolean; errored: boolean } {
  const mine = frames.filter((f) => f.plane === "events");
  const runs = new Set(mine.filter((f) => f.events.some((e) => e.type === "TEXT_MESSAGE_CONTENT" && typeof e.delta === "string" && e.delta.includes(token))).map((f) => f.runId));
  const own = mine.filter((f) => runs.has(f.runId));
  return { text: runs.size > 0, started: own.some((f) => f.events.some((e) => e.type === "RUN_STARTED")), errored: own.some((f) => f.events.some((e) => e.type === "RUN_ERROR")) };
}
const whole = (p: { text: boolean; started: boolean; errored: boolean }): boolean => p.text && p.started && p.errored;

/** Whether any session transcript under the sandbox's Claude profile holds `token` now. */
function onDisk(token: string): boolean {
  const projects = join(home, ".claude", "projects");
  try {
    for (const folder of readdirSync(projects)) {
      for (const file of readdirSync(join(projects, folder))) {
        if (file.endsWith(".jsonl") && readFileSync(join(projects, folder, file), "utf8").includes(token)) return true;
      }
    }
  } catch { /* a profile with no projects folder yet holds nothing */ }
  return false;
}

interface Rep { readonly token: string; readonly windowOpen: boolean; readonly cardTurn: boolean }
interface Arm { readonly launched: boolean; readonly startFailure?: string; readonly refused?: boolean; readonly reps: readonly Rep[]; readonly frames: readonly SeatFrame[] }
type Started = { readonly seat: SeatRef } | { readonly failure: string };

/** A turn the seat answered with a refusal that proves nothing ran, such as a command reader that has not said hello yet. */
const refusedBeforeTaken = (error: unknown): boolean => error instanceof Error && (error as { outcome?: unknown }).outcome === "not-executed";

let up = false;
let mesh: Mesh | undefined;
const seats: SeatRef[] = [];
let stopFollow = (): void => {};
try {
  const started = cotal(["up", "-f", join(root, "mesh.yaml"), "--server", server, "--detach"]);
  if (started.status !== 0) throw new Error("the mesh did not start");
  up = true;
  process.chdir(root);
  Object.assign(process.env, { HOME: home, XDG_CONFIG_HOME: config, COTAL_HOME: cotalHome });
  const { openLiveMesh } = await import("../src/owner-session/index.js");
  const opened = await openLiveMesh({ space, server, log: () => {}, stop: () => {}, startManager: async () => "", recordedManager: async () => undefined });
  mesh = opened;
  const framesOf = new Map<string, SeatFrame[]>();
  stopFollow = opened.followFrames((frame) => {
    const key = `${frame.owner}.${frame.actor}`;
    framesOf.set(key, [...(framesOf.get(key) ?? []), frame]);
  });

  /** A seat of the real Claude Code, once it serves turns, or the fixed label of the step it did not pass. */
  const launch = async (name: string): Promise<Started> => {
    let seat: SeatRef | undefined;
    try { seat = await opened.spawn({ name, agent: "claude", model: "mock-model", cwd }); }
    catch (error) {
      // A seat still starting is waited for, as an operator would.
      if (!/launch status uncertain - its process is running/.test(error instanceof Error ? error.message : "")) return { failure: "the Manager refused the spawn" };
      for (const end = Date.now() + JOIN_MS; Date.now() < end && !seat; await sleep(1000)) {
        const rows: SeatRow[] = (await opened.seats().catch(() => ({ rows: [] as SeatRow[] }))).rows;
        seat = rows.find((row) => row.name === name && row.status !== "offline");
      }
    }
    if (!seat) return { failure: "the seat did not join within the wait" };
    seats.push(seat);
    for (const end = Date.now() + JOIN_MS; Date.now() < end && !opened.served(seat)?.turn; ) await sleep(250);
    return opened.served(seat)?.turn ? { seat } : { failure: "the seat joined and never served turns" };
  };
  /** Stop a seat once its arm has its frames, so each arm starts with no other Claude Code seat running. */
  const retire = async (seat: SeatRef): Promise<void> => {
    await opened.despawn(seat).catch(() => {});
    const at = seats.indexOf(seat);
    if (at >= 0) seats.splice(at, 1);
  };
  const framesFor = (seat: SeatRef): readonly SeatFrame[] => framesOf.get(`${seat.owner}.${seat.actor}`) ?? [];

  /** One normal turn on its own seat, and the frames once its run finished or the wait ran out. */
  const control = async (): Promise<Arm> => {
    const started = await launch("claude-control");
    if ("failure" in started) return { launched: false, startFailure: started.failure, reps: [], frames: [] };
    const { seat } = started;
    const token = `ET-${randomBytes(4).toString("hex")}`;
    const cardTurn = opened.served(seat)?.turn === true;
    try { await opened.agentCall(seat, "turn", { text: `${token} ECHO:fine` }); }
    catch (error) { const frames = framesFor(seat); await retire(seat); return { launched: true, refused: refusedBeforeTaken(error), reps: [], frames }; }
    await until(() => holds(framesFor(seat), "RUN_FINISHED"), TURN_MS);
    await sleep(1500);
    const frames = framesFor(seat);
    await retire(seat);
    return { launched: true, reps: [{ token, windowOpen: false, cardTurn }], frames };
  };

  /** The error turn, REPS times on one seat. When `afterLine` is true the provider holds its error until the prompt's line is on disk,
   *  and the suite then releases it. When it is false the provider sends the error in the same step it receives the request, and in that
   *  step reads whether the line was on disk, so the count of repetitions with the line not yet on disk is what the provider saw and
   *  not what a poll saw afterwards. A repetition counts only when its turn was sent, the error was sent, and the seat came back to
   *  idle before the next one. The seat is stopped when its arm ends. */
  const errorArm = async (name: string, afterLine: boolean): Promise<Arm> => {
    const started = await launch(name);
    if ("failure" in started) return { launched: false, startFailure: started.failure, reps: [], frames: [] };
    const { seat } = started;
    const reps: Rep[] = [];
    let refused = false;
    for (let n = 0; n < REPS; n++) {
      const token = `ET-${randomBytes(4).toString("hex")}`;
      const hold = provider.holdNextFailure(afterLine ? {} : { immediate: true, sample: () => !onDisk(token) });
      let windowOpen = false;
      let ready = false;
      const cardTurn = opened.served(seat)?.turn === true;
      try {
        await opened.agentCall(seat, "turn", { text: `${token} FAIL:400` });
        ready = await until(hold.arrived, ARRIVE_MS) && (!afterLine || await until(() => onDisk(token), DISK_MS));
        windowOpen = afterLine ? false : hold.sampled() === true;
      } catch (error) { ready = false; refused = refusedBeforeTaken(error); }
      finally { hold.release(); }
      if (!ready) break;
      await until(() => publishedOf(framesFor(seat), token).errored, SETTLE_MS);
      reps.push({ token, windowOpen, cardTurn });
      if (!(await until(() => opened.presence(seat)?.status === "idle", IDLE_MS))) break;
    }
    const frames = framesFor(seat);
    await retire(seat);
    return { launched: true, refused, reps, frames };
  };

  /** Whether a connection to the provider's address is refused now: the one fact the refused-connection arm stands on. */
  const addressRefuses = (): Promise<boolean> => new Promise((done) => {
    const socket = connect({ host: "127.0.0.1", port: Number(new URL(provider.url).port) });
    const timer = setTimeout(() => { socket.destroy(); done(false); }, 5_000);
    socket.once("connect", () => { clearTimeout(timer); socket.destroy(); done(false); });
    socket.once("error", (error: NodeJS.ErrnoException) => { clearTimeout(timer); done(error.code === "ECONNREFUSED"); });
  });

  interface Refused { readonly launched: boolean; readonly startFailure?: string; readonly refuses: boolean; readonly sent: boolean; readonly early: boolean; readonly worked: boolean; readonly ended: boolean; readonly errored: boolean; readonly idleAfter: string }

  /** The time from sending the turn to the seat being idle again, as a bucket and never as seconds. */
  const bucketOf = (ms: number | undefined): string => (ms === undefined ? "not-ended" : ms < 30_000 ? "under-30s" : ms < 120_000 ? "under-120s" : "over-120s");

  /** One turn to a seat whose provider address refuses connections. With `closedFirst` false the seat is launched while the provider is
   *  up, so it reads a real address, and the listener is closed before the turn is sent. With it true the listener is closed before the
   *  seat is launched, so the seat starts against an address that already refuses. The turn is watched for EARLY_MS for its run start
   *  and the user's text, and then for END_MS more for the seat to come back to idle. */
  const refusedArm = async (name: string, closedFirst: boolean): Promise<Refused> => {
    const none = { refuses: false, sent: false, early: false, worked: false, ended: false, errored: false, idleAfter: "not-ended" };
    if (closedFirst) await provider.close();
    const started = await launch(name);
    if ("failure" in started) return { ...none, launched: false, startFailure: started.failure };
    const { seat } = started;
    await provider.close();
    const refuses = await addressRefuses();
    if (!refuses) { await retire(seat); return { ...none, launched: true, refuses }; }
    const token = `ET-${randomBytes(4).toString("hex")}`;
    const sentAt = Date.now();
    try { await opened.agentCall(seat, "turn", { text: `${token} hello` }); }
    catch { await retire(seat); return { ...none, launched: true, refuses }; }
    let early = false, worked = false, ended = false, idleAt: number | undefined;
    for (; Date.now() - sentAt < EARLY_MS + END_MS; await sleep(250)) {
      const p = publishedOf(framesFor(seat), token);
      const status = opened.presence(seat)?.status;
      if (status !== undefined && status !== "idle") worked = true;
      if (!early && Date.now() - sentAt <= EARLY_MS && p.text && p.started) early = true;
      if (worked && status === "idle") { ended = true; idleAt = Date.now() - sentAt; break; }
    }
    if (ended) await until(() => publishedOf(framesFor(seat), token).errored, SETTLE_MS);
    const errored = publishedOf(framesFor(seat), token).errored;
    await retire(seat);
    return { launched: true, refuses, sent: true, early, worked, ended, errored, idleAfter: bucketOf(idleAt) };
  };

  const normal = await control();
  const atOnce = await errorArm("claude-error-at-once", false);
  const afterLine = await errorArm("claude-error-after-line", true);
  const refusedAfterLaunch = await refusedArm("claude-refused-after-launch", false);
  const refusedFromStart = await refusedArm("claude-refused-from-start", true);

  const line = (label: string, arm: Arm) => {
    const wholes = arm.reps.filter((r) => whole(publishedOf(arm.frames, r.token))).length;
    if (arm.startFailure) console.log(`  ${label}: start-failure=${arm.startFailure}`);
    console.log(`  ${label}: seat=${yes(arm.launched)} ran=${arm.reps.length} of ${REPS} line-not-yet-on-disk=${arm.reps.filter((r) => r.windowOpen).length} published=${wholes}`);
    arm.reps.forEach((r, i) => {
      const p = publishedOf(arm.frames, r.token);
      console.log(`  ${label} rep=${i + 1} card-turn-at-send=${yes(r.cardTurn)} line-not-yet-on-disk=${yes(r.windowOpen)} provider-saw-prompt=${yes(providerSaw(r.token))} run-started=${yes(p.started)} user-text=${yes(p.text)} run-error=${yes(p.errored)}`);
    });
  };
  const only = normal.reps[0];
  console.log(`  control: seat=${yes(normal.launched)} card-turn-at-send=${yes(only?.cardTurn === true)} turn=${yes(only !== undefined)} provider-saw-prompt=${yes(only !== undefined && providerSaw(only.token))} run-started=${yes(holds(normal.frames, "RUN_STARTED"))} run-finished=${yes(holds(normal.frames, "RUN_FINISHED"))}`);
  line("error-at-once", atOnce);
  line("error-after-line", afterLine);

  if (!normal.launched || only === undefined) for (const name of ["control: the provider received the prompt", "control: the seat's event channel holds a run start", "control: the seat's event channel holds a run finish"]) notReached(name, normal.launched ? (normal.refused ? "the seat refused the turn before taking it" : "the seat refused the turn") : `the seat did not start: ${normal.startFailure ?? "no step named"}`);
  else {
    cell("control: the provider received the prompt", providerSaw(only.token));
    cell("control: the seat's event channel holds a run start", holds(normal.frames, "RUN_STARTED"));
    cell("control: the seat's event channel holds a run finish", holds(normal.frames, "RUN_FINISHED"));
  }

  const grade = (label: string, arm: Arm, raceNeeded: boolean): void => {
    const received = `${label}: the provider received every prompt`;
    const published = `${label}: every repetition published its run start, the user's text and a run error`;
    if (!arm.launched || arm.reps.length < REPS) {
      const why = arm.launched ? (arm.refused ? "the seat refused a turn before taking it" : "not every repetition ran to the end") : `the seat did not start: ${arm.startFailure ?? "no step named"}`;
      notReached(received, why);
      notReached(published, why);
      return;
    }
    cell(received, arm.reps.every((r) => providerSaw(r.token)));
    const wholes = arm.reps.filter((r) => whole(publishedOf(arm.frames, r.token))).length;
    if (raceNeeded && wholes === REPS && !arm.reps.some((r) => r.windowOpen)) notReached(published, "the prompt's line was already on disk when every error was released, so the race had no room to happen");
    else cell(published, wholes === REPS);
  };
  grade("error released at once", atOnce, true);
  grade("error released after the prompt's line is on disk", afterLine, false);

  const gradeRefused = (label: string, r: Refused): void => {
    if (r.startFailure) console.log(`  ${label}: start-failure=${r.startFailure}`);
    console.log(`  ${label}: seat=${yes(r.launched)} address-refuses-connections=${yes(r.refuses)} turn-sent=${yes(r.sent)} run-start-and-text-within-${EARLY_MS / 1000}s=${yes(r.early)} seat-worked=${yes(r.worked)} seat-idle-after-turn=${yes(r.ended)} send-to-idle=${r.idleAfter} run-error=${yes(r.errored)}`);
    const earlyCell = `${label}: the run start and the user's text are published within ${EARLY_MS / 1000}s of the turn, while it may still be open`;
    const errorCell = `${label}: once the turn has ended, a run error is published`;
    if (!r.launched || !r.refuses || !r.sent) {
      const why = !r.launched ? `the seat did not start: ${r.startFailure ?? "no step named"}` : !r.refuses ? "the provider's address still accepted a connection" : "the seat did not take the turn";
      notReached(earlyCell, why);
      notReached(errorCell, why);
    } else {
      cell(earlyCell, r.early);
      if (r.ended) cell(errorCell, r.errored);
      else notReached(errorCell, "the turn had not ended within the wait");
    }
  };
  gradeRefused("refused connection after launch", refusedAfterLaunch);
  gradeRefused("refused connection from the start", refusedFromStart);
} catch {
  failed++;
  console.log("  ✗ FAIL: the suite could not run to its cells");
} finally {
  stopFollow();
  for (const seat of seats) await mesh?.despawn(seat).catch(() => {});
  await mesh?.close().catch(() => {});
  if (up) {
    const down = ["down", "--yes"];
    assertSmokeSandboxDown(anchor, down, { cwd: root, env });
    cotal(down);
  }
  await provider.close();
  for (const folder of new Set([scratch, seatTmp])) rmSync(folder, { recursive: true, force: true });
}

if (passed + failed + unreached !== EXPECTED_CELLS) { failed++; console.log(`  ✗ FAIL: the suite ran ${passed + failed + unreached} of its ${EXPECTED_CELLS} cells`); }
if (unreached > 0) console.log(`NOT REACHED: ${unreached} cell(s) were not put to the code, so this run proves nothing for them`);
console.log(`error-turn-publishes.smoke: ${passed} passed, ${failed} failed, ${unreached} not reached`);
emitSentinel({ passed, failed });
process.exit(failed > 0 || unreached > 0 ? 1 : 0);
