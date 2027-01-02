/**
 * An agent's own sign-in ends with the agent (`src/seat-life-end.ts`). The Manager is a real object and its ends are the
 * real ones: a stop, a shutdown, the end of a sleeping agent and a start that fails. The broker, the agent app and its
 * sign-out are stand-ins, and every sign-in is made up. The agent's program is a real process that takes the sign-in as
 * the real one does (core's seat-sign-in.ts).
 *
 * Run: pnpm smoke:own-sign-in-ends
 */
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { awaitSeatStart, beginSeatSignIn, bindSeatSignIn, claimSeatSignIn, hasSeatSignIn, mintLifecycleUid, newIdentity, readSeatSignIn, registry, type AgentHandle, type AttachSession,
  type Connector, type LaunchOpts, type SeatSignIn } from "@cotal-ai/core";
import { createSuite, privateUserHome } from "@cotal-ai/smoke-kit";
import { Manager, type FreeSlotCause } from "../src/manager.js";
import { retireFencedSleepingSeat } from "../src/sleep-relaunch.js";

const { check, finish } = createSuite();
const user = privateUserHome();
process.env.COTAL_HOME = user.dir;
const root = realpathSync(mkdtempSync(join(tmpdir(), "cotal-own-sign-in-ends-"))), space = "ends", APP = "own-sign-in-app", AUTH = "auth.json";
mkdirSync(join(root, ".cotal", "agents"), { recursive: true });
writeFileSync(join(root, ".cotal", "agents", "worker.md"), "---\nname: worker\n---\nworker persona\n");

const signedOut: string[] = [];
let launching: ((opts: LaunchOpts) => void) | undefined;
registry.register({
  kind: "connector", name: APP, requires: ["node"],
  buildLaunch: (opts) => { launching?.(opts); return { command: "true", args: [], env: {} }; },
  ownSignIn: { credentials: AUTH, unavailable: () => undefined, signIn: async () => {}, signOut: async (home) => { signedOut.push(home); } },
} as Connector);

/** Someone signed in for an agent of this name, as `cotal spawn --own-sign-in` has them do. */
function waiting(name: string): SeatSignIn {
  const one = beginSeatSignIn(root, APP, space, name, AUTH);
  writeFileSync(join(one.home, AUTH), "made up");
  return awaitSeatStart(one)!;
}
function serving(name: string, lifecycleUid: string): string {
  const one = waiting(name);
  if (!bindSeatSignIn(one, lifecycleUid)) throw new Error("the sign-in couldn't be tied to this life");
  return one.home;
}
const gone = (home: string): boolean => !hasSeatSignIn(home) && readdirSync(home).length === 0;
async function until(done: () => boolean, ms: number): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((next) => setTimeout(next, 50))) if (done()) return true;
  return done();
}

const program = join(root, "agent.mjs");
writeFileSync(program, `const { claimSeatSignIn } = await import(process.argv[2]);\nconsole.log(await claimSeatSignIn(process.argv[3], process.argv[4], 5000));\nsetInterval(() => {}, 1000);\n`);
/** The agent's program, once it has its sign-in. */
async function runs(home: string, lifecycleUid: string): Promise<ChildProcess> {
  const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), program, pathToFileURL(join(import.meta.dirname, "..", "..", "..", "packages", "core", "src", "seat-sign-in.ts")).href, home, lifecycleUid],
    { stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
  const [said] = await once(child.stdout!, "data") as [Buffer];
  if (said.toString().trim() !== "mine") throw new Error(`the agent's program didn't get its sign-in: ${said}`);
  return child;
}
async function ends(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const ended = once(child, "exit");
  child.kill("SIGKILL");
  await ended;
}

const session: AttachSession = { cols: 80, rows: 24, backlog: () => Buffer.alloc(0), onData: () => () => {}, onExit: () => () => {}, write: () => {}, resize: () => {} };
const handleOf = (name: string, over: Partial<AgentHandle> = {}): AgentHandle =>
  ({ name, kind: "fake", status: () => "exited", stop: () => {}, waitForExit: async () => {}, interrupt: () => {}, attach: () => session, ...over });
interface Row {
  id: string; name: string; lifecycleUid: string; handle: AgentHandle; spawner: string; suppressCleanup: boolean; terminalizing: boolean; startedAt: number;
  launch: { allowSubscribe: string[]; source: { kind: "persona" } };
}
interface ManagerInternals {
  agents: Map<string, Row>; config: unknown; startState: unknown;
  namesCapacity: { freeSlot(a: Row, floor: boolean, cause: FreeSlotCause): void };
  opStop(a: Record<string, unknown>, caller: string, admin: boolean): Promise<{ ok: boolean }>;
  teardownManagedAgents(): Promise<void>;
}
/** A Manager on this workspace with one running agent, on an open mesh. */
function managerWith(name: string, lifecycleUid: string, handle = handleOf(name), suppressCleanup = false): ManagerInternals {
  const manager = new Manager({ space, runtime: "pty", workspaceRoot: root, preserveStopTimeoutMs: 200 }) as unknown as ManagerInternals;
  Object.assign(manager, {
    runtime: { kind: "fake", spawn: () => handleOf(name) },
    ep: { ref: () => ({ id: "local.manager", name: "manager", role: "manager" }), getRoster: () => [], on: () => {}, off: () => {}, waitForPresenceSnapshot: async () => {},
      releaseManagerLease: async () => {}, releaseDaemonRenewalLease: async () => {}, stop: async () => {} },
    attach: { stop: async () => {} },
  });
  manager.agents.set(name, { id: newIdentity().id, name, lifecycleUid, handle, spawner: "u_lead.actor", suppressCleanup, terminalizing: false, startedAt: Date.now(), launch: { allowSubscribe: [], source: { kind: "persona" } } });
  return manager;
}
const log = console.error;
const quiet = async <T>(run: () => Promise<T> | T): Promise<T> => {
  console.error = () => {};
  try { return await run(); } finally { console.error = log; }
};

const programs: ChildProcess[] = [];
try {
  {
    const life = mintLifecycleUid(), home = serving("worker", life), other = serving("other", mintLifecycleUid()), mine = waiting("mine");
    const asleep = managerWith("worker", life, undefined, true);
    await quiet(() => asleep.namesCapacity.freeSlot(asleep.agents.get("worker")!, true, "process-exit"));
    await new Promise((next) => setTimeout(next, 300));
    check("an agent that goes to sleep keeps its sign-in", readSeatSignIn(home)?.state.kind === "life" && existsSync(join(home, AUTH)) && signedOut.length === 0);
    const reply = await quiet(() => managerWith("worker", life).opStop({ name: "worker", graceful: true }, "u_lead.actor", false));
    check("a stop for good signs it out in its own folder and deletes it", reply.ok && await until(() => gone(home), 5_000) && signedOut.join() === home, { reply, left: readdirSync(home), signedOut });
    check("another agent's stays, and so does one that waits for its start", readSeatSignIn(other)?.state.kind === "life" && readSeatSignIn(mine.home)?.state.kind === "waiting" && existsSync(join(other, AUTH)) && existsSync(join(mine.home, AUTH)));
  }
  {
    const life = mintLifecycleUid(), home = serving("sleeper", life), manager = managerWith("sleeper", life);
    manager.agents.delete("sleeper");
    const record = { version: "cotal-seat-record/v2", state: "asleep", agent: { name: "sleeper", identity: { mode: "open", id: newIdentity().id, lifecycleUid: life }, launch: { allowSubscribe: [], source: { kind: "persona" } } } } as unknown as Parameters<typeof retireFencedSleepingSeat>[4];
    await quiet(() => retireFencedSleepingSeat(manager as unknown as Manager, manager.config as never, manager.startState as never, "sleeper", record));
    check("ending an agent that sleeps does the same", await until(() => gone(home), 5_000) && signedOut.at(-1) === home, readdirSync(home));
  }
  {
    const life = mintLifecycleUid(), home = serving("closing", life), child = await runs(home, life);
    programs.push(child);
    const before = signedOut.length;
    const held = handleOf("closing", { status: () => "running", stop: () => { throw new Error("the stop was refused"); }, waitForExit: () => new Promise(() => {}) });
    const failed = await quiet(() => managerWith("closing", life, held).teardownManagedAgents().then(() => undefined, (error: Error) => error.message));
    check("a Manager that closes says that it couldn't stop the agent", !!failed?.includes("could not prove every seat exited"), failed);
    check("from then on no start can use the agent's sign-in", readSeatSignIn(home)?.state.kind === "ending" && await claimSeatSignIn(home, life, 0) === "ending" && await claimSeatSignIn(home, mintLifecycleUid(), 0) === "ending");
    await new Promise((next) => setTimeout(next, 1_500));
    check("but it stays as long as the agent's program runs, and nobody is signed out", existsSync(join(home, AUTH)) && signedOut.length === before && child.exitCode === null);
    await ends(child);
    check("it goes as soon as that program has ended", await until(() => gone(home), 8_000) && signedOut.at(-1) === home, readdirSync(home));
  }
  {
    const one = waiting("worker");
    let life: string | undefined;
    // The command ties the sign-in to the life that the Manager names when it accepts the start.
    launching = ({ lifecycleUid }) => { if (lifecycleUid && life === undefined && bindSeatSignIn(one, lifecycleUid)) life = lifecycleUid; };
    const manager = managerWith("somebody-else", mintLifecycleUid()) as unknown as Manager;
    const reply = await quiet(() => manager.startAgent({ name: "worker", agent: APP, events: false }, undefined, { onLaunched: () => { throw new Error("the start failed after the launch"); } }));
    launching = undefined;
    check("a start that fails after the Manager accepted it", !reply.ok && !!reply.error?.includes("the start failed after the launch") && life !== undefined, { reply, life });
    check("leaves no sign-in", await until(() => gone(one.home), 5_000) && signedOut.at(-1) === one.home, readdirSync(one.home));
    check("so the next command has the person sign in again", waiting("worker").state.kind === "waiting");
  }
} finally {
  console.error = log;
  await Promise.all(programs.map(ends));
  user.restore();
  rmSync(root, { recursive: true, force: true });
}
finish();
// A Manager that never ran keeps timers of its own.
process.exit();
