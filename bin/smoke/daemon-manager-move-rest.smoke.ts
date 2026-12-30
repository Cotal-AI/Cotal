/** A Manager whose agents would end with it moves to the installed version while they sleep, and nobody loses a turn.
 *  The Manager and its agents are a model here. The mover, the rest and the wake are the real ones. */
import assertBase from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { REST_RECORD, type RestDeps } from "@cotal-ai/cli/update-rest";
import { countedAssert, emitSentinel } from "@cotal-ai/smoke-kit";
import { localProcessPath, seatRecordPath } from "@cotal-ai/workspace";
import { managerAsker, sharedConnection, type OpenConnection } from "@cotal-ai/workspace/control";
import { createIdleMover, type MoverDeps } from "../daemon/manager-move.js";
import { moveNote } from "../daemon/manager-move-note.js";
import { ManagerUnit } from "../daemon/manager-unit.js";
import type { Live } from "../daemon/manager.js";

const counted = countedAssert(assertBase);
const assert: typeof assertBase = counted.assert;
const OLD = "0.252.0", NEW = "0.253.0", TICK = 5_000;
type Agent = { uid: string; state: "running" | "asleep"; busy?: string; sleepAt?: number; blind?: true; hidden?: true };
type Reply = Awaited<ReturnType<RestDeps["ask"]>>;

function fixture(agents: Record<string, Agent>, over: { preflight?: () => Promise<void>; launch?: () => boolean; keepsOld?: false; older?: true; unbound?: true; refusesChanges?: true; onSleep?: (name: string) => void; onRefused?: (name: string) => void } = {}) {
  const root = mkdtempSync(join(tmpdir(), "cotal-rest-move-")), intent = join(root, "intent.json");
  writeFileSync(intent, "{}");
  let time = Date.now();
  const calls: string[] = [], ended: string[] = [], logged: string[] = [];
  let asking = 0;
  const unit = (version: string, pid: number) => new ManagerUnit({ alive: () => true } as never, {} as never, { v: 1, nonce: "n", version } as never, { pid, birth: `b-${pid}`, launch: `l-${pid}` } as never);
  const old = unit(OLD, 5101), next = unit(NEW, 5102);
  for (const child of [old, next]) child.observations = async () => [{ kind: "manager-supervisor", state: over.unbound ? "unpinned" : "pinned" }];
  const attempts = new Map<unknown, string>();
  const running = () => Object.entries(agents).filter(([, agent]) => agent.state === "running");
  const live = { view: { space: "demo", state: "answering", restarts: 0, instanceId: "inst" }, stopping: false, failures: 0, child: old } as unknown as Live;
  const record = (name: string): void => {
    const agent = agents[name]!, path = seatRecordPath(root, "demo", name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ version: "cotal-seat-record/v2", state: agent.state === "asleep" ? "asleep" : "live", agent: { identity: { lifecycleUid: agent.uid } }, ...(agent.sleepAt === undefined ? {} : { sleep: { at: agent.sleepAt } }) }));
  };
  for (const name of Object.keys(agents)) record(name);
  const asleep = (name: string): void => {
    const { busy: _turn, ...rest } = agents[name]!;
    agents[name] = { ...rest, state: "asleep", sleepAt: Date.now() };
    record(name);
  };
  const ok = (data: unknown): Reply => ({ ok: true, answered: true, data }) as Reply;
  const no = (code: string, error: string): Reply => ({ ok: false, answered: true, code, error, outcome: "not-executed" }) as Reply;
  const ask: RestDeps["ask"] = async (command, args) => {
    const name = String(args?.name ?? ""), agent = agents[name];
    if (command === "ps") return ok(Object.entries(agents).filter(([, a]) => !a.hidden).map(([n, a]) => ({ name: n, agent: "claude", mode: "pty", status: a.state, lifecycleUid: a.uid })));
    if (command === "runPs") return ok([]);
    if (!agent) return no("not-found", `no agent ${name}`);
    if (command === "sleep" && args?.check === true) {
      calls.push(`check ${name}`);
      if (over.older) return no("bad-request", "unknown argument check");
      return agent.busy ? no("failed-precondition", `${name} ${agent.busy}`) : ok({ name, lifecycleUid: agent.uid, check: { background: agent.blind ? "unknown" : "none", terminals: 0, children: [] } });
    }
    if (command === "sleep") {
      if (agent.state === "asleep") return ok({ name, lifecycleUid: agent.uid, asleepAt: agent.sleepAt });
      if (agent.busy) {
        const refused = no("failed-precondition", `${name} ${agent.busy}`);
        over.onRefused?.(name);
        return refused;
      }
      calls.push(`sleep ${name}`);
      asleep(name); over.onSleep?.(name);
      return ok({ name, lifecycleUid: agent.uid, asleepAt: agent.sleepAt });
    }
    if (command === "wake") {
      calls.push(`wake ${name} on ${(live.child as ManagerUnit | undefined)?.version}`);
      agent.state = "running"; record(name);
      return ok({ name, lifecycleUid: agent.uid });
    }
    return no("unimplemented", command);
  };
  const deps = {
    now: () => time, version: NEW, enabled: true, closed: () => false, held: () => false,
    probe: async () => ({ ok: true, data: { custody: "legacy", agentCount: running().length, stopImpact: {
      agentScope: "manager", maintenance: "active", resumeRequired: false, stopping: false, lifecycleInFlight: 1, reservedLaunches: 0, retirementsPending: 0, deprovisioningInFlight: 0, staticReconciliationInFlight: 0,
      agents: running().map(([name, { uid }]) => ({ name, lifecycleUid: uid, defaultAction: "stop" })),
    } } }),
    generationCall: async (_child: unknown, _attempt: string, op: string) => op === "inspect" ? { seats: running().length, workflowsActive: false, knowsGate: true } : over.refusesChanges ? Promise.reject(new Error("the Manager closed the connection")) : void calls.push(op),
    attempts, retries: { local: () => {}, keep: () => {}, settle: (child: unknown) => void attempts.delete(child) }, resume: () => {},
    stop: async (l: Live) => { calls.push("stop"); for (const [name] of running()) ended.push(name); l.child = undefined; },
    launch: async (l: Live) => { calls.push("launch"); if (over.launch?.() === false) throw new Error("the replacement did not start"); l.child = next; l.view = { ...l.view, state: "answering" }; return l.view; },
    launchRetainedOld: over.keepsOld === false ? undefined : async (l: Live) => { calls.push("launch old"); l.child = old; l.view = { ...l.view, state: "answering" }; return l.view; },
    failed: (l: Live) => l.view, schedule: () => {}, refresh: async () => {}, notify: () => {}, root: () => root, intent: () => intent,
    mismatch: () => undefined, reason: (error: unknown) => String(error), prerequisites: over.preflight ?? (async () => {}), probeReplacementBoot: async () => {},
    rest: { asker: () => { asking++; return { ask, end: () => void asking-- }; }, reopens: async () => true },
  } as unknown as MoverDeps;
  let mover = createIdleMover(deps);
  const log = console.log;
  /** One health tick of the service, and what it started, up to `ms` of real time. */
  const tick = async (step = TICK, ms = 40): Promise<void> => {
    time += step;
    live.agents = { space: "demo", observedAt: "now", state: "read", agents: running().map(([name]) => ({ name })) } as unknown as Live["agents"];
    console.log = (...args: unknown[]) => void logged.push(args.join(" "));
    try { if (live.child) await mover(live, live.child, () => !attempts.has(live.child)); await new Promise(done => setTimeout(done, ms)); } finally { console.log = log; }
  };
  return {
    agents, calls, ended, logged, live, root, tick, old, next,
    ticks: async (seconds: number) => { for (let i = 0; i < seconds * 1000 / TICK; i++) await tick(); },
    /** The service starts again: it knows only what is on disk. */
    restart: () => { mover = createIdleMover(deps); },
    note: () => moveNote(live, time).next,
    recordLeft: () => existsSync(localProcessPath(REST_RECORD, { root, space: "demo" })),
    states: () => Object.values(agents).map(({ state }) => state).join(" "),
    /** A person puts an agent to sleep and ends what it was doing. */
    person: asleep,
    close: () => {
      assert.equal(asking, 0, "every rest and every wake ended its requests");
      rmSync(root, { recursive: true, force: true });
    },
  };
}
const two = (): Record<string, Agent> => ({ first: { uid: "uid-first", state: "running" }, second: { uid: "uid-second", state: "running" } });
const slept = (calls: readonly string[]) => calls.filter(call => call.startsWith("sleep "));

{
  const f = fixture({ ...two(), third: { uid: "uid-third", state: "asleep", sleepAt: 1_000 } });
  await f.ticks(50);
  assert.equal(slept(f.calls).length, 0, "nobody sleeps before all have been idle for a minute");
  assert.equal(f.live.child, f.old);
  await f.ticks(60);
  assert.equal(f.live.child, f.next, "the Manager has the installed version");
  assert.deepEqual(f.ended, [], "no agent ended with the old Manager");
  assert.ok(f.calls.indexOf("sleep second") < f.calls.indexOf("stop") && f.calls.indexOf("sleep first") < f.calls.indexOf("stop"), "all sleep before the stop");
  assert.deepEqual(f.calls.filter(call => call.startsWith("wake ")).sort(), [`wake first on ${NEW}`, `wake second on ${NEW}`], "both woke on the new version, and the agent a person put to sleep did not");
  assert.equal(f.states(), "running running asleep");
  assert.equal(f.recordLeft(), false, "no record is left");
  assert.equal(f.calls.filter(call => call === "stop").length, 1);
  console.log("PASS R1 idle agents sleep after a quiet minute, the Manager moves, they wake on the new version, and a person's sleeping agent stays asleep");
  f.close();
}
{
  const agents = two(); agents.second!.busy = "has a turn in progress";
  const f = fixture(agents);
  await f.ticks(200);
  assert.equal(slept(f.calls).length, 0, "nobody sleeps while one works");
  assert.equal(f.live.child, f.old);
  assert.match(f.note() ?? "", /waits, because: second has a turn in progress\./);
  assert.ok(f.calls.filter(call => call === "check second").length <= 2, "a working agent is asked every five minutes, not on each tick");
  delete agents.second!.busy;
  await f.ticks(420);
  assert.equal(f.live.child, f.next, "the Manager moves once the work is done");
  assert.deepEqual(f.ended, []);
  assert.equal(f.states(), "running running");
  assert.equal(f.note(), undefined, "status has nothing left to say");
  console.log("PASS R2 one working agent keeps all awake, status names it, and the Manager moves once it is done");
  f.close();
}
{
  const agents = two();
  const f = fixture(agents, { onSleep: name => { agents[name === "first" ? "second" : "first"]!.busy = "has a turn in progress"; } });
  await f.ticks(75);
  assert.equal(f.states().split(" ").sort().join(" "), "asleep running", "one sleeps when the other begins a turn");
  await f.tick(130_000, 3_600);
  assert.equal(f.states(), "running running", "the sleeping one woke again");
  assert.equal(f.live.child, f.old);
  assert.ok(!f.calls.includes("stop"), "nothing was stopped");
  assert.equal(f.recordLeft(), false);
  assert.match(f.note() ?? "", /has a turn in progress/);
  console.log("PASS R3 when an agent begins a turn while others sleep already, those wake again after two minutes and nothing stops");
  f.close();
}
{
  const f = fixture(two(), { older: true });
  await f.ticks(700);
  assert.equal(slept(f.calls).length, 0);
  assert.equal(f.live.child, f.old);
  assert.equal(f.calls.filter(call => call === "check first").length, 1, "a Manager from before the question is asked once");
  assert.equal(f.logged.filter(line => /outside custody/.test(line)).length, 1);
  console.log("PASS R4 a Manager from before the sleep question stays, and is asked once");
  f.close();
}
{
  const f = fixture({ ...two(), other: { uid: "uid-other", state: "running", hidden: true } });
  await f.ticks(120);
  assert.equal(slept(f.calls).length, 0, "nobody sleeps for a stop that would end an agent this sign-in cannot reach");
  assert.match(f.note() ?? "", /agents that this computer's sign-in cannot put to sleep/);
  f.close();
  const agents = two(); agents.first!.blind = true;
  const g = fixture(agents);
  await g.ticks(120);
  assert.equal(slept(g.calls).length, 0, "nobody sleeps when a background command could be lost");
  assert.match(g.note() ?? "", /not known whether first would lose work outside a turn/);
  console.log("PASS R5 an agent of another account, and one that cannot rule out background work, keep the Manager as it is");
  g.close();
}
{
  const f = fixture(two(), { preflight: async () => { throw new Error("private words"); } });
  await f.ticks(120);
  assert.equal(slept(f.calls).length, 0, "nobody sleeps for a replacement that cannot start");
  assert.match(f.note() ?? "", /Replacement prerequisites could not be confirmed/);
  assert.doesNotMatch(f.note() ?? "", /private words/);
  console.log("PASS R6 nobody sleeps when the replacement could not start");
  f.close();
}
{
  let launches = 0;
  const f = fixture(two(), { launch: () => { launches++; return false; } });
  await f.ticks(120);
  assert.equal(launches, 1);
  assert.equal(f.live.child, f.old, "the old version runs again");
  assert.equal(f.states(), "running running", "both woke on it");
  assert.deepEqual(f.calls.filter(call => call.startsWith("wake ")).sort(), [`wake first on ${OLD}`, `wake second on ${OLD}`]);
  const before = slept(f.calls).length;
  await f.ticks(1_800);
  assert.equal(slept(f.calls).length, before, "they do not sleep again within half an hour of a move that failed");
  f.close();
  // The service of an installation keeps no old runtime: it starts the new version again.
  let tries = 0;
  const g = fixture(two(), { keepsOld: false, launch: () => ++tries > 1 });
  await g.ticks(70);
  await g.tick(TICK, 1_500);
  assert.equal(tries, 2);
  assert.equal(g.live.child, g.next);
  await g.ticks(10);
  assert.equal(g.states(), "running running", "both woke on the new version after its second start");
  assert.deepEqual([g.ended, g.recordLeft()], [[], false]);
  console.log("PASS R7 a replacement that does not start brings the agents back on the Manager that answers next, and an old one is left alone for an hour");
  g.close();
}
{
  const agents = two();
  const f = fixture(agents);
  await f.ticks(75);
  // The service ends in between: agents of its record sleep, and a person woke one and put it to sleep again.
  const left = fixture(two());
  const at = Date.now();
  Object.assign(left.agents.first!, { state: "asleep", sleepAt: at });
  Object.assign(left.agents.second!, { state: "asleep", sleepAt: at + 5_000 });
  for (const name of ["first", "second"]) writeFileSync(seatRecordPath(left.root, "demo", name), JSON.stringify({ version: "cotal-seat-record/v2", state: "asleep", agent: { identity: { lifecycleUid: `uid-${name}` } }, sleep: { at: left.agents[name]!.sleepAt } }));
  writeFileSync(localProcessPath(REST_RECORD, { root: left.root, space: "demo" }), JSON.stringify({ v: 1, space: "demo", targetVersion: NEW, waitingFor: [], agents: ["first", "second"].map(name => ({ name, lifecycleUid: `uid-${name}`, round: 1, askedAt: at - 10, asleepAt: at })) }));
  left.restart();
  await left.tick(TICK, 200);
  assert.deepEqual(left.calls.filter(call => call.startsWith("wake ")), [`wake first on ${OLD}`], "the recorded sleep ends, and a later one of a person's does not");
  assert.equal(left.recordLeft(), false);
  assert.deepEqual(left.ended, []);
  console.log("PASS R8 a service that starts again wakes the agents its predecessor left asleep, and only those");
  f.close(); left.close();
}
{
  const f = fixture(two(), { refusesChanges: true });
  await f.ticks(65);
  assert.equal(slept(f.calls).length, 2);
  await f.ticks(60);
  assert.equal(f.live.child, f.old, "the Manager refused the move and never confirmed its rollback");
  assert.equal(f.states(), "running running", "the agents are awake all the same");
  assert.deepEqual([f.ended, f.recordLeft()], [[], false]);
  await f.ticks(1_800);
  assert.equal(slept(f.calls).length, 2, "they do not sleep again soon");
  f.close();
  const g = fixture(two(), { unbound: true });
  await g.ticks(400);
  if (process.platform === "linux") {
    assert.equal(slept(g.calls).length, 0, "nobody sleeps for a move that the Manager would refuse");
    assert.match(g.note() ?? "", /waits, because: it does not take changes from this background service\./);
  } else assert.equal(g.live.child, g.next, "only Linux binds a Manager to its service");
  console.log("PASS R9 agents wake after a move whose rollback is never confirmed, and do not sleep for a Manager that takes no changes from this service");
  g.close();
}
for (const [ending, launch] of [["succeeds", undefined], ["fails", () => false]] as const) {
  const f = fixture(two(), { onSleep: name => { if (name === "first") f.agents.second!.busy = "has a turn in progress"; }, ...(launch ? { launch } : {}) });
  await f.ticks(75);
  assert.equal(f.states(), "asleep running", "one waits asleep for the other's turn");
  f.person("second");
  await f.tick(TICK, 3_600);
  await f.ticks(20);
  assert.equal(f.live.child, launch ? f.old : f.next);
  assert.equal(f.states(), "running asleep", `the agent a person stopped meanwhile stays asleep when the move ${ending}`);
  assert.deepEqual([f.ended, f.recordLeft()], [[], false]);
  f.close();
}
{
  const f = fixture(two(), { onSleep: name => { if (name === "first") f.agents.second!.busy = "has a turn in progress"; } });
  await f.ticks(75);
  delete f.agents.second!.busy;
  await f.tick(TICK, 3_600);
  await f.ticks(20);
  assert.equal(f.live.child, f.next);
  assert.deepEqual(slept(f.calls), ["sleep first", "sleep second"]);
  assert.equal(f.states(), "running running", "an agent that ended its turn by itself slept for the move and is awake again");
  f.close();
  const g = fixture(two(), { onSleep: name => { if (name === "first") g.agents.second!.busy = "has a turn in progress"; }, onRefused: name => g.person(name) });
  await g.ticks(120);
  assert.equal(g.live.child, g.next);
  assert.equal(g.states(), "running asleep", "a refused sleep is not the service's when a person stops that agent right after it");
  console.log("PASS R10 an agent that a person puts to sleep while the service waits for it stays asleep, and one that the service puts to sleep wakes");
  g.close();
}
{
  let dials = 0;
  const dial = async (): Promise<OpenConnection> => {
    if (++dials === 2) throw new Error("not admitted");
    let closed = false;
    const end = async () => { closed = true; };
    return { name: `c${dials}`, nc: { isClosed: () => closed, closed: () => new Promise(() => {}), drain: end, close: end } as unknown as OpenConnection["nc"] };
  };
  const shared = sharedConnection(), [one, other] = await Promise.all([shared.use(dial), shared.use(dial)]);
  assert.equal(one, other, "requests that start together share one connection");
  assert.equal(await shared.use(dial), one);
  assert.equal(dials, 1);
  await one!.nc.close();
  await assert.rejects(shared.use(dial), /not admitted/);
  assert.equal((await shared.use(dial)).name, "c3", "a closed connection and a failed dial are dialled again");
  const last = await shared.use(dial);
  await shared.close();
  assert.equal(last.nc.isClosed(), true);
  console.log("PASS R11 the requests of one sign-in share a connection");
}
{
  const f = fixture(two()), record = localProcessPath(REST_RECORD, { root: f.root, space: "demo" });
  writeFileSync(record, "{");
  await f.ticks(200);
  assert.equal(f.live.child, f.old);
  assert.equal(slept(f.calls).length, 0, "nobody sleeps while the record of an earlier rest cannot be read");
  assert.match(f.note() ?? "", /may still be asleep: .*could not be read: .*update-rest/);
  assert.equal(f.logged.some(line => /awake again/.test(line)), false, "nobody is reported awake");
  rmSync(record);
  await f.ticks(120);
  assert.equal(f.live.child, f.next, "the Manager moves once the file is gone");
  assert.equal(f.states(), "running running");
  console.log("PASS R12 a record that cannot be read shows in status, and nobody sleeps or is reported awake until it is gone");
  f.close();
}
{
  // A broker that only counts who connects. The instance id names no Manager, so each question ends after its connect.
  const open = new Set<Socket>();
  let connects = 0, signIns = 0, refuses = false;
  const broker = createServer((socket) => {
    connects++;
    open.add(socket);
    socket.on("close", () => open.delete(socket)).on("error", () => {});
    socket.on("data", (data) => { if (data.includes("PING")) socket.write("PONG\r\n"); });
    socket.write(`INFO ${JSON.stringify({ server_id: "stand-in", version: "2.15.1", proto: 1, headers: true, max_payload: 1_048_576 })}\r\n`);
  });
  await new Promise<void>((listening) => broker.listen(0, "127.0.0.1", listening));
  const server = `nats://127.0.0.1:${(broker.address() as AddressInfo).port}`, now = Date.now;
  const signIn = async () => { signIns++; if (refuses) throw new Error("no sign-in"); return { space: "demo", server, auth: {} }; };
  const { ask, end } = managerAsker({ versionSkew: (text) => text, roster: async () => [] }, { instanceId: "inst" }, signIn);
  const asks = () => Promise.all(["first", "second", "third"].map((name) => ask("sleep", { name, check: true }, 200)));
  const settled = async (count: number) => { for (let i = 0; i < 100 && open.size !== count; i++) await new Promise((done) => setTimeout(done, 20)); return open.size; };
  try {
    assert.equal((await asks()).some(({ ok }) => ok), false);
    await asks();
    assert.deepEqual([signIns, connects], [1, 1], "the checks of all agents go over one connection");
    Date.now = () => now() + 130_000;
    await asks();
    assert.deepEqual([signIns, connects, await settled(1)], [2, 2, 1], "a renewed sign-in opens its own connection and closes the one before");
    Date.now = () => now() + 260_000;
    refuses = true;
    await asks();
    assert.deepEqual([signIns, connects], [3, 2], "the present sign-in is used on when it cannot be renewed");
    end();
    assert.equal(await settled(0), 0);
  } finally { Date.now = now; for (const socket of open) socket.destroy(); broker.close(); }
  console.log("PASS R13 the questions about many agents use up one connect for each sign-in");
}
emitSentinel({ passed: counted.cells(), failed: 0 });
