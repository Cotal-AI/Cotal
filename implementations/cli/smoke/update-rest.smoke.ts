/** An update puts the agents of a Manager to sleep, and wakes them on its new version. The Manager here is a stand-in that
 *  answers as the real one does. No broker, no agent program. */
import nodeAssert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { countedAssert, emitSentinel } from "@cotal-ai/smoke-kit";
import { daemonManagerRoot, homeCotalDir, localProcessPath, recordMesh, shellPath, stackJournalPath } from "@cotal-ai/workspace";
import type { ManagerReply } from "@cotal-ai/workspace/control";
import { notAllAsleep, restAllSeen } from "../src/commands/down-keep-agents.js";
import { readRestRecord, REST_RECORD, restAgents, restingLines, restStayLines, serviceMovesLine, wakeRested, wokenLines, type RestDeps, type RestHost, type WakeDeps } from "../src/commands/update-rest.js";
import { updateServices } from "../src/commands/update-services.js";
import { managerStack, moveRight, noMoveLines, silentManagerLine, type StayingManager } from "../src/commands/update-stay.js";
import type { UpdateRuntime } from "../src/commands/update.js";

const counted = countedAssert(nodeAssert);
const assert: typeof nodeAssert = counted.assert;
const check = (name: string): void => { console.log(`PASS ${name}`); };

interface Agent {
  readonly uid: string;
  readonly startedBy?: string;
  readonly conversation: string;
  status: "running" | "asleep" | "exited";
  asleepAt?: number;
  /** Why it cannot sleep now. */
  busy?: string;
  /** Why it can never sleep. */
  never?: string;
  background?: "none" | "unknown";
  terminals?: number;
  wakeFails?: string;
  /** Messages kept while it sleeps, and those it has read. */
  kept: string[];
  read: string[];
}

/** A Manager with agents, as far as an update asks it. */
class StandIn {
  readonly agents = new Map<string, Agent>();
  readonly order: string[] = [];
  runs: { runId: string; state: string }[] = [];
  /** What a Manager from before the question answers to it. */
  older?: ManagerReply;
  /** What it answers when asked for its workflow runs, in place of the list. */
  runsAnswer?: ManagerReply;
  clock = 0;
  afterSleep: (name: string) => void = () => {};

  add(name: string, more: Partial<Agent> = {}): Agent {
    const agent: Agent = { uid: `uid-${name}`, conversation: `talk-${name}`, status: "running", kept: [], read: [], ...more };
    this.agents.set(name, agent);
    return agent;
  }
  send(name: string, text: string): void {
    const agent = this.agents.get(name)!;
    (agent.status === "asleep" ? agent.kept : agent.read).push(text);
  }
  private children(name: string): string[] {
    return [...this.agents].filter(([, agent]) => agent.startedBy === name && agent.status === "running").map(([child]) => child);
  }
  sleep(name: string, now = false): ManagerReply {
    const agent = this.agents.get(name)!;
    const refuse = (error: string): ManagerReply => ({ ok: false, code: "failed-precondition", nativeOutcome: "not-executed", answered: true, error });
    if (agent.status === "asleep") return { ok: true, data: { name, lifecycleUid: agent.uid, asleepAt: agent.asleepAt } };
    if (agent.busy && !now) return refuse(`${name} ${agent.busy}`);
    if (this.children(name).length > 0 && !now) return refuse(`${name} has running agents it started (${this.children(name).join(", ")})`);
    agent.status = "asleep";
    agent.asleepAt = this.clock = Math.max(this.clock + 1, Date.now());
    delete agent.busy;
    this.order.push(`sleep ${name}`);
    this.afterSleep(name);
    return { ok: true, data: { name, lifecycleUid: agent.uid, asleepAt: agent.asleepAt } };
  }
  readonly ask: RestDeps["ask"] = async (command, args) => {
    if (command === "ps") return { ok: true, data: [...this.agents].map(([name, agent]) => ({ name, agent: "claude", mode: "pty", status: agent.status, lifecycleUid: agent.uid })) };
    if (command === "runPs") return this.runsAnswer ?? { ok: true, data: this.runs };
    const name = String(args?.name), agent = this.agents.get(name);
    if (!agent) return { ok: false, code: "not-found", nativeOutcome: "not-executed", answered: true, error: `no agent ${name} on this Manager` };
    if (command === "wake") {
      if (agent.wakeFails) return { ok: false, code: "unavailable", nativeOutcome: "not-executed", error: `${name}'s wake did not start; ${name} is still asleep: ${agent.wakeFails}` };
      agent.status = "running";
      agent.read.push(...agent.kept.splice(0));
      this.order.push(`wake ${name}`);
      return { ok: true, data: { name, lifecycleUid: agent.uid } };
    }
    if (args?.check !== true) return this.sleep(name);
    if (this.older) return this.older;
    if (agent.never) return { ok: false, code: "unimplemented", nativeOutcome: "not-executed", answered: true, error: `${name} ${agent.never}` };
    if (agent.busy) return { ok: false, code: "failed-precondition", nativeOutcome: "not-executed", answered: true, error: `${name} ${agent.busy}` };
    const children = this.children(name);
    return { ok: true, data: { name, lifecycleUid: agent.uid, check: { background: agent.background ?? "none", terminals: agent.terminals ?? 0, ...(children.length > 0 ? { children } : {}) } } };
  };
}

const folder = mkdtempSync(join(tmpdir(), "cotal-update-rest-"));
let folders = 0;
function host(): RestHost {
  const root = join(folder, `stack-${folders++}`);
  mkdirSync(join(root, ".cotal"), { recursive: true });
  return { space: "lab", root, targetVersion: "9.9.9" };
}
const staying = (at: RestHost): StayingManager => ({ ...at, oldVersion: "9.9.8", stack: "recorded", localKey: true, packaged: false });
/** `onPause` runs at each wait. Its true ends the wait, as Ctrl-C does. */
function deps(manager: StandIn, onPause: (wait: number) => boolean | void = () => { throw new Error("the update waited"); }, watched = true): RestDeps & { lines: string[] } {
  let waits = 0;
  const lines: string[] = [];
  return { ask: manager.ask, reopens: async () => true, watched, out: (line) => { lines.push(line); }, lines, pause: async () => onPause(++waits) === true };
}
const wakeDeps = (manager: StandIn) => ({ ask: manager.ask, pause: async () => {} });
const recordFile = (at: RestHost): string => localProcessPath(REST_RECORD, at);

try {
  {
    const at = host(), manager = new StandIn();
    manager.add("first");
    manager.add("parent");
    manager.add("child", { startedBy: "parent" });
    manager.add("resting", { status: "asleep", asleepAt: 7 });
    const asked = deps(manager);
    assert.deepEqual(await restAgents(at, asked), { kind: "asleep" });
    assert.deepEqual(manager.order, ["sleep first", "sleep child", "sleep parent"]);
    assert.deepEqual(asked.lines, []);
    check("an agent goes to sleep after the agents it started");
    assert.deepEqual(readRestRecord(at)!.agents.map(({ name, lifecycleUid, asleepAt }) => [name, lifecycleUid, asleepAt]), ["first", "child", "parent"].map((name) => [name, `uid-${name}`, manager.agents.get(name)!.asleepAt]));
    check("the record names each agent the update put to sleep, with the start of its sleep");
    manager.send("first", "while asleep");
    const woken = await wakeRested(at, wakeDeps(manager));
    assert.deepEqual(manager.order.slice(3), ["wake parent", "wake first", "wake child"]);
    assert.deepEqual(manager.agents.get("first")!.read, ["while asleep"]);
    assert.equal(manager.agents.get("first")!.conversation, "talk-first");
    check("an agent wakes before the agents it started, and reads a message sent meanwhile once");
    assert.equal(manager.agents.get("resting")!.status, "asleep");
    assert.equal(manager.agents.get("resting")!.asleepAt, 7);
    check("an agent a person had put to sleep stays asleep");
    assert.equal(existsSync(recordFile(at)), false);
    assert.deepEqual(wokenLines("lab", woken), ["Awake again in the space lab, each in its conversation: parent, first and child."]);
    check("no record stays when all are awake");
  }
  {
    const at = host(), manager = new StandIn();
    manager.add("first");
    manager.add("parent");
    manager.add("child", { startedBy: "parent" });
    // The turn starts in the second in which the first two go to sleep.
    manager.afterSleep = (name) => { if (name === "child") manager.agents.get("parent")!.busy = "is in a turn (working)"; };
    const waitingFor: unknown[] = [];
    const asked = deps(manager, (wait) => {
      waitingFor.push(readRestRecord(at)!.waitingFor.map(({ agent, reason }) => [agent, reason]));
      if (wait === 2) delete manager.agents.get("parent")!.busy;
    });
    assert.deepEqual(await restAgents(at, asked), { kind: "asleep" });
    assert.deepEqual(waitingFor[0], [["parent", "parent is in a turn (working)"]]);
    assert.deepEqual(asked.lines, [
      "The agent host for lab moves to Cotal 9.9.9 when its agents are asleep. The update waits, because:",
      "  parent is in a turn (working)",
      "    cotal sleep parent --now --space lab",
      "  Asleep until then: first and child.",
      "  A `--now` line above ends what that agent is doing and keeps its conversation. The update wakes it with the others.",
      "  If parent waits for an answer from one of the sleeping agents, its turn can't end by itself; the line above ends it.",
      "  Ctrl-C stops the wait. `cotal update` goes on from here later.",
    ]);
    check("an agent that starts a turn after the first ones sleep is named once and waited for");
    await wakeRested(at, wakeDeps(manager));
    assert.deepEqual([...manager.agents.values()].map(({ status }) => status), ["running", "running", "running"]);
    check("when its turn has ended, all go on to sleep and wake");
  }
  {
    const at = host(), manager = new StandIn();
    manager.add("parent");
    manager.add("child", { startedBy: "parent" });
    manager.add("resting", { status: "asleep", asleepAt: 7 });
    manager.afterSleep = (name) => { if (name === "child") manager.agents.get("parent")!.busy = "is in a turn (working)"; };
    const rest = await restAgents(at, deps(manager, () => true));
    assert.equal(rest.kind, "busy");
    const record = readRestRecord(at)!;
    assert.deepEqual(record.agents.map(({ name }) => name), ["child"]);
    const stay = restStayLines(staying(at), rest as Extract<typeof rest, { kind: "busy" }>, record).join("\n");
    assert.match(stay, /^The agent host for lab stays on 9\.9\.8\.\nAn update to Cotal 9\.9\.9 put child to sleep on the agent host for lab at .+\. Messages for it are kept\.\n  Waiting since .+: parent is in a turn \(working\)\n    cotal sleep parent --now --space lab\nRun `cotal update` to finish it\. That wakes it\.$/);
    assert.deepEqual(restingLines(record, at.root), stay.split("\n").slice(1));
    check("a person who ends the wait reads who sleeps, who is waited for since when, and how to go on");
    delete manager.agents.get("parent")!.busy;
    assert.deepEqual(await restAgents(at, deps(manager)), { kind: "asleep" });
    await wakeRested(at, wakeDeps(manager));
    assert.deepEqual([...manager.agents].map(([name, { status }]) => `${name} ${status}`), ["parent running", "child running", "resting asleep"]);
    check("the next update goes on from the record and wakes the agents of both");
  }
  {
    const at = host(), manager = new StandIn();
    manager.add("parent");
    manager.add("child", { startedBy: "parent" });
    manager.afterSleep = (name) => { if (name === "child") manager.agents.get("parent")!.busy = "is in a turn (waiting for child)"; };
    const asked = deps(manager, (wait) => { if (wait === 2) manager.sleep("parent", true); });
    assert.deepEqual(await restAgents(at, asked), { kind: "asleep" });
    assert.ok(asked.lines.includes("    cotal sleep parent --now --space lab"));
    await wakeRested(at, wakeDeps(manager));
    assert.deepEqual([...manager.agents.values()].map(({ status }) => status), ["running", "running"]);
    check("a turn that waits for a sleeping agent ends by the printed command, and both wake");
  }
  {
    const at: RestHost = { ...host(), by: "stop" }, manager = new StandIn();
    manager.add("parent");
    manager.add("child", { startedBy: "parent", background: "unknown" });
    manager.add("resting", { status: "asleep", asleepAt: 7 });
    manager.afterSleep = (name) => { if (name === "child") manager.agents.get("parent")!.busy = "is in a turn (working)"; };
    const asked = deps(manager, () => true), rest = await restAgents(at, asked);
    assert.deepEqual(asked.lines, [
      "This stop cannot see whether child runs a command in the background. Such a command ends when the agent goes to sleep.",
      "The stack of lab stops when its agents are asleep. This stop waits, because:",
      "  parent is in a turn (working)",
      "    cotal sleep parent --now --space lab",
      "  Asleep until then: child.",
      "  A `--now` line above ends what that agent is doing and keeps its conversation. The next `cotal up` wakes it with the others.",
      "  If parent waits for an answer from one of the sleeping agents, its turn can't end by itself; the line above ends it.",
      "  Ctrl-C stops the wait. `cotal down --keep-agents` goes on from here later, and `cotal up` wakes the sleeping agents.",
    ]);
    check("a stop that keeps its agents says what it waits for in its own words");
    const record = readRestRecord(at)!;
    assert.equal(record.by, "stop");
    assert.match(restingLines(record, at.root).join("\n"), /^`cotal down --keep-agents` put child to sleep on the agent host for lab at .+\. Messages for it are kept\.\nRun `cotal up` in .+ to wake it\.$/);
    const partial = notAllAsleep(at, rest, ["child"])!;
    assert.deepEqual([partial.outcome, partial.code, partial.message], ["partial", "OPERATION_PARTIAL", "not every agent is asleep; the stack was not stopped"]);
    assert.match(partial.remedy ?? "", /The next `cotal up` wakes it with the others\. Asleep already: child\. `cotal up` wakes it in its conversation$/);
    check("when the wait ends, the stack is left running and the agent asleep is named with the way to wake it");
    delete manager.agents.get("parent")!.busy;
    const rested = await restAgents(at, deps(manager));
    assert.deepEqual([rested, notAllAsleep(at, rested, [])], [{ kind: "asleep" }, undefined]);
    assert.equal(readRestRecord(at)!.by, "stop");
    await wakeRested(at, wakeDeps(manager));
    assert.deepEqual([...manager.agents].map(([name, { status }]) => `${name} ${status}`), ["parent running", "child running", "resting asleep"]);
    assert.equal(existsSync(recordFile(at)), false);
    check("the same stop goes on later, and the agents of both wake while one that a person put to sleep stays asleep");
    assert.deepEqual(wokenLines("lab", { awake: [], asleep: [], gone: ["first"] }, "stop"), ["The agent host for lab no longer lists first, which the stop had put to sleep."]);
  }
  {
    const at: RestHost = { ...host(), by: "stop" }, manager = new StandIn();
    manager.add("first");
    manager.add("fixed", { never: "runs on an open mesh, where it can't sleep" });
    const rest = await restAgents(at, deps(manager));
    assert.equal(rest.kind, "cannot");
    assert.deepEqual([manager.order, existsSync(recordFile(at))], [[], false]);
    const refused = notAllAsleep(at, rest, [])!;
    assert.deepEqual([refused.outcome, refused.code], ["refused", "LIFECYCLE_BLOCKED"]);
    assert.ok(!/Asleep already/.test(refused.remedy ?? ""));
    check("one agent that can never sleep refuses the stop before any other goes to sleep");
  }
  {
    /** A person without `admin` asks. The host lists only `mine`. Its status counts the same and leaves the limits out, or,
     *  on a host for a remote space, counts every agent and gives them. */
    const person = (manager: StandIn, remote: boolean): RestDeps => ({
      ...deps(manager),
      ask: async (command, args, timeoutMs) => {
        const counted = [...manager.agents].filter(([name, { status }]) => status !== "asleep" && (remote || name.startsWith("mine"))).length;
        if (command === "managerStatus") return { ok: true, data: { agentCount: counted, ...(remote ? { slotLimit: { maxAgents: 50, aboveLimit: false } } : {}) } };
        const reply = await manager.ask(command, args, timeoutMs);
        return command === "ps" && reply.ok ? { ok: true, data: (reply.data as { name: string }[]).filter(({ name }) => name.startsWith("mine")) } : reply;
      },
    });
    for (const remote of [false, true]) {
      const at: RestHost = { ...host(), by: "stop" }, manager = new StandIn();
      manager.add("mine");
      manager.add("theirs");
      assert.deepEqual(await restAllSeen(at, person(manager, remote), true), { kind: "hidden" });
      assert.deepEqual([manager.order, existsSync(recordFile(at))], [[], false]);
      check(`another person's running agent that ${remote ? "the host of a remote space" : "the host"} does not list refuses the stop, and nobody is put to sleep`);
    }
    {
      const at: RestHost = { ...host(), by: "stop" }, manager = new StandIn();
      manager.add("mine");
      manager.add("mine-ended", { status: "exited" });
      assert.deepEqual(await restAllSeen(at, person(manager, true), true), { kind: "asleep" });
      assert.deepEqual(manager.order, ["sleep mine"]);
      check("on the host of a remote space a person whose agents are the only ones there stops it with them asleep");
    }
    {
      const at: RestHost = { ...host(), by: "stop" }, manager = new StandIn();
      manager.add("mine");
      manager.afterSleep = () => { manager.add("theirs"); };
      assert.deepEqual(await restAllSeen(at, person(manager, true), true), { kind: "hidden" });
      assert.deepEqual(readRestRecord(at)!.agents.map(({ name }) => name), ["mine"]);
      check("one that starts while the others go to sleep refuses the stop as well, and those asleep stay in the record");
    }
    const at: RestHost = { ...host(), by: "stop" };
    for (const silent of ["ps", "managerStatus"]) {
      const manager = new StandIn(), asked = person(manager, true);
      assert.deepEqual(await restAllSeen(at, { ...asked, ask: async (command, args, timeoutMs) => command === silent ? { ok: false, error: "no reply" } : asked.ask(command, args, timeoutMs) }, true), { kind: "unread" });
    }
    const refused = notAllAsleep(at, { kind: "hidden" }, [])!;
    assert.deepEqual([refused.outcome, refused.code, refused.message], ["refused", "LIFECYCLE_BLOCKED", "your sign-in does not show every agent of this stack, so an agent of another person could end without being asked; the stack was not stopped"]);
    assert.match(refused.remedy ?? "", /a sign-in that has the `admin` scope/);
    check("a sign-in that sees only its own agents refuses the stop, which would end the others unasked");
  }
  {
    const at = host(), manager = new StandIn();
    manager.add("first");
    await restAgents({ ...at, by: "stop" }, deps(manager));
    assert.deepEqual(await restAgents(at, deps(manager)), { kind: "asleep" });
    const record = readRestRecord(at)!;
    assert.deepEqual([record.by, record.agents.map(({ name }) => name)], [undefined, ["first"]]);
    check("an update that comes to the record of a stop takes it over and wakes its agents");
  }
  for (const next of ["cotal update", "cotal up"]) {
    const at = host(), manager = new StandIn();
    manager.add("parent");
    manager.add("child", { startedBy: "parent" });
    manager.add("resting", { status: "asleep", asleepAt: 7 });
    manager.afterSleep = (name) => { if (name === "child") manager.agents.get("parent")!.busy = "is in a turn (waiting for child)"; };
    assert.equal((await restAgents(at, deps(manager, () => true))).kind, "busy");
    manager.sleep("parent", true);
    if (next === "cotal update") assert.deepEqual(await restAgents(at, deps(manager)), { kind: "asleep" });
    const shown = async (uid: string) => [...manager.agents.values()].find((agent) => agent.uid === uid)?.asleepAt;
    await wakeRested(at, { ...wakeDeps(manager), sleepStart: shown });
    assert.deepEqual([...manager.agents].map(([name, { status }]) => `${name} ${status}`), ["parent running", "child running", "resting asleep"]);
    assert.equal(existsSync(recordFile(at)), false);
    check(`the printed command used after the wait was ended: ${next} wakes that agent as well`);
  }
  {
    const at = host(), manager = new StandIn();
    for (const name of ["first", "second", "third"]) manager.add(name);
    let sleeps = 0;
    // The third request gets no answer: the update ends there.
    const cut: RestDeps["ask"] = (command, args, timeoutMs) =>
      command === "sleep" && args?.check !== true && ++sleeps === 3 ? new Promise<never>(() => {}) : manager.ask(command, args, timeoutMs);
    void restAgents(at, { ...deps(manager), ask: cut });
    const recorded = () => readRestRecord(at)?.agents.map(({ name, asleepAt }) => `${name} ${asleepAt === undefined ? "asked" : "asleep"}`).sort();
    for (let i = 0; i < 200 && recorded()?.join() !== "first asleep,second asleep,third asked"; i++) await new Promise((done) => setTimeout(done, 10));
    assert.deepEqual(recorded(), ["first asleep", "second asleep", "third asked"]);
    assert.equal(restingLines(readRestRecord(at), at.root)[0]?.includes("first") && restingLines(readRestRecord(at), at.root)[0]?.includes("second"), true);
    check("an update that ends after the second sleep leaves a record of all it asked");
    // Meanwhile a person woke the first and put it to sleep again.
    manager.agents.get("first")!.asleepAt = 5_000;
    const shown = async (uid: string) => [...manager.agents.values()].find((agent) => agent.uid === uid)?.asleepAt;
    const woken = await wakeRested(at, { ...wakeDeps(manager), sleepStart: shown });
    assert.deepEqual(woken, { awake: ["second"], asleep: [], gone: [] });
    assert.deepEqual([...manager.agents].map(([name, { status }]) => `${name} ${status}`), ["first asleep", "second running", "third running"]);
    assert.equal(existsSync(recordFile(at)), false);
    check("the next run wakes only the sleep the update began");
  }
  {
    const at = host(), manager = new StandIn();
    for (const name of ["first", "second", "third"]) manager.add(name);
    // A person puts the second to sleep after the update asked about it, and before the update's own request.
    const person: RestDeps["ask"] = async (command, args, timeoutMs) => {
      if (command === "sleep" && args?.name === "second" && args.check !== true && manager.agents.get("second")!.status === "running") {
        manager.sleep("second");
        manager.agents.get("second")!.asleepAt! -= 60_000;
      }
      return manager.ask(command, args, timeoutMs);
    };
    assert.deepEqual(await restAgents(at, { ...deps(manager), ask: person }), { kind: "asleep" });
    assert.deepEqual(readRestRecord(at)!.agents.map(({ name }) => name).sort(), ["first", "third"]);
    await wakeRested(at, wakeDeps(manager));
    assert.deepEqual([...manager.agents].map(([name, { status }]) => `${name} ${status}`), ["first running", "second asleep", "third running"]);
    check("an agent that a person put to sleep a moment earlier stays asleep");
  }
  {
    const at = host(), manager = new StandIn();
    for (const name of ["first", "second", "third", "fourth"]) manager.add(name);
    let sleeps = 0;
    const cut: RestDeps["ask"] = (command, args, timeoutMs) =>
      command === "sleep" && args?.check !== true && ++sleeps === 4 ? (manager.sleep("fourth"), new Promise<never>(() => {})) : manager.ask(command, args, timeoutMs);
    void restAgents(at, { ...deps(manager), ask: cut });
    const recorded = () => readRestRecord(at)?.agents.filter(({ asleepAt }) => asleepAt !== undefined).length;
    for (let i = 0; i < 200 && recorded() !== 3; i++) await new Promise((done) => setTimeout(done, 10));
    // A person woke the first and put it to sleep again, and stopped the second.
    await new Promise((done) => setTimeout(done, 40));
    manager.agents.get("first")!.asleepAt = Date.now() - 20;
    manager.agents.delete("second");
    assert.deepEqual(await restAgents(at, deps(manager)), { kind: "asleep" });
    assert.deepEqual(readRestRecord(at)!.agents.map(({ name, asleepAt }) => [name, asleepAt]).sort(), ["fourth", "third"].map((name) => [name, manager.agents.get(name)!.asleepAt]));
    await wakeRested(at, wakeDeps(manager));
    assert.deepEqual([...manager.agents].map(([name, { status }]) => `${name} ${status}`), ["first asleep", "third running", "fourth running"]);
    check("an update that goes on asks the manager which of the recorded sleeps are still its own, also for one without an answer");
  }
  {
    const at = host(), manager = new StandIn();
    for (const name of ["first", "second", "third"]) manager.add(name);
    await restAgents(at, deps(manager));
    manager.agents.get("second")!.wakeFails = "its folder is gone";
    const woken = await wakeRested(at, wakeDeps(manager));
    assert.deepEqual([...manager.agents].map(([name, { status }]) => `${name} ${status}`), ["first running", "second asleep", "third running"]);
    assert.deepEqual(wokenLines("lab", woken).slice(1), ["Still asleep: second's wake did not start; second is still asleep: its folder is gone", "    cotal wake second --space lab"]);
    assert.deepEqual(readRestRecord(at)!.agents.map(({ name }) => name), ["second"]);
    check("an agent that does not wake holds up no other, is named with the command, and stays in the record");
  }
  {
    const at = host(), manager = new StandIn(), names = ["first", "second", "third", "fourth", "fifth"];
    for (const name of names) manager.add(name);
    await restAgents(at, deps(manager));
    const woken = await wakeRested(at, { ...wakeDeps(manager), stopped: () => manager.order.some((step) => step.startsWith("wake ")) });
    const left = names.filter((name) => manager.agents.get(name)!.status === "asleep");
    assert.ok(left.length >= 2 && left.length < 5);
    assert.deepEqual([woken.awake.length, woken.asleep, woken.gone, [...woken.kept!].sort()], [5 - left.length, [], [], [...left].sort()]);
    assert.match(wokenLines("lab", woken, "stop").join("\n"), /^Awake again .+\nNot woken, because a stop was requested: .+\. The next `cotal up` wakes them\.$/);
    assert.deepEqual(readRestRecord(at)!.agents.map(({ name }) => name).sort(), [...left].sort());
    await wakeRested(at, wakeDeps(manager));
    assert.ok([...manager.agents.values()].every(({ status }) => status === "running") && !existsSync(recordFile(at)));
    check("a stop requested during the wake wakes no further agent, and the next start wakes the rest");
  }
  {
    const at = host(), manager = new StandIn();
    for (const name of ["first", "second"]) manager.add(name);
    await restAgents(at, deps(manager));
    let stopping = false;
    const cut: WakeDeps["ask"] = async (command, args, timeoutMs) => {
      if (command !== "wake") return manager.ask(command, args, timeoutMs);
      stopping = true;
      return { ok: false, error: "the connection closed" };
    };
    assert.deepEqual(await wakeRested(at, { ...wakeDeps(manager), ask: cut, stopped: () => stopping }), { awake: [], asleep: [], gone: [], kept: ["first", "second"] });
    assert.deepEqual(readRestRecord(at)!.agents.map(({ name }) => name), ["first", "second"]);
    check("a wake that the stop cut off keeps its agent for the next start and is not named with a command that needs the host");
  }
  {
    const at = host(), manager = new StandIn();
    manager.add("first");
    manager.add("server", { busy: "has a background command running. It can sleep when that has ended; `cotal sleep server --now` ends it." });
    const asked = deps(manager, (wait) => wait === 3);
    const rest = await restAgents(at, asked);
    assert.equal(rest.kind, "busy");
    assert.deepEqual(manager.order, []);
    assert.equal(existsSync(recordFile(at)), false);
    assert.ok(asked.lines.includes("    cotal sleep server --now --space lab") && asked.lines.includes("  Ctrl-C stops the wait. Nothing has changed on the agent host yet."));
    check("background work that never ends shows its command, and ending the wait has changed nothing");
    const alone = await restAgents(at, deps(manager, undefined, false));
    assert.equal(alone.kind, "busy");
    const lines = restStayLines(staying(at), alone as Extract<typeof alone, { kind: "busy" }>, undefined);
    assert.equal(lines[0], "The agent host for lab stays on 9.9.8. The update moves it when its agents are asleep, and these are busy. Its agents keep working, but no new agent can start there until it restarts.");
    assert.ok(lines.includes("    cotal sleep server --now --space lab"));
    assert.deepEqual(manager.order, []);
    check("without a person at a terminal the update does not wait before the first sleep");
  }
  {
    const at = host(), manager = new StandIn();
    manager.add("parent");
    manager.add("child", { startedBy: "parent" });
    manager.afterSleep = (name) => { if (name === "child") manager.agents.get("parent")!.busy = "is in a turn (working)"; };
    const asked = deps(manager, (wait) => { if (wait === 3) delete manager.agents.get("parent")!.busy; }, false);
    assert.deepEqual(await restAgents(at, asked), { kind: "asleep" });
    assert.ok(!asked.lines.some((line) => line.includes("Ctrl-C")));
    check("once an agent sleeps, an update nobody watches waits as well, and never ends a turn itself");
  }
  for (const [what, older] of Object.entries<ManagerReply>({
    "the question": { ok: false, code: "bad-request", nativeOutcome: "not-executed", error: "args do not validate against the input schema: must NOT have additional properties: check" },
    sleep: { ok: false, code: "unimplemented", preSubmitRefusal: true, nativeOutcome: "not-executed", error: "Manager m does not support sleep. Update that Manager and try again." },
    inspect: { ok: false, code: "not-found", nativeOutcome: "not-executed", error: "command \"inspect\" is not in manager's visible surface; describe lists ps, status" },
  })) {
    const manager = new StandIn();
    manager.add("first");
    manager.older = older;
    assert.deepEqual(await restAgents(host(), deps(manager)), { kind: "older" });
    assert.deepEqual(manager.order, []);
    check(`a Manager that does not know ${what} is told from one whose agents could sleep`);
  }
  {
    const manager = new StandIn();
    manager.add("first");
    const ask: RestDeps["ask"] = async (command, args, timeoutMs) => {
      if (command !== "sleep" || args?.name !== "late") return manager.ask(command, args, timeoutMs);
      manager.agents.delete("late");
      return { ok: false, code: "not-found", preSubmitRefusal: true, nativeOutcome: "not-executed", error: "could not resolve \"late\": no agent late" };
    };
    manager.add("late");
    manager.runsAnswer = { ok: false, code: "not-found", nativeOutcome: "not-executed", error: "command \"run-ps\" is not in manager's visible surface; describe lists ps, sleep, status" };
    const asked = deps(manager, () => {});
    assert.deepEqual(await restAgents(host(), { ...asked, ask }), { kind: "asleep" });
    assert.deepEqual(manager.order, ["sleep first"]);
    check("an agent that ends while it is asked is not taken for an older Manager");
    assert.equal(asked.lines.at(-1), "The update cannot see whether a workflow run is in progress there. A step that asks a sleeping agent fails.");
    check("where the workflow runs are not shown, the update says so before the first sleep and goes on");
  }
  {
    const at = host(), manager = new StandIn();
    manager.add("first");
    manager.runsAnswer = { ok: false, code: "unimplemented", nativeOutcome: "not-executed", answered: true, error: "this manager hosts no workflow runs" };
    const asked = deps(manager);
    assert.deepEqual(await restAgents(at, asked), { kind: "asleep" });
    assert.deepEqual(asked.lines, []);
    check("a Manager that hosts no workflow runs has none to wait for");
    const failing = new StandIn();
    failing.add("first");
    failing.runsAnswer = { ok: false, code: "unavailable", nativeOutcome: "not-executed", answered: true, error: "the run store did not answer" };
    assert.equal((await restAgents(host(), deps(failing, undefined, false))).kind, "busy");
    check("a list of workflow runs that could not be read holds the update");
  }
  {
    const at = host(), manager = new StandIn();
    manager.add("parent");
    manager.add("child", { startedBy: "parent" });
    const inside = await restAgents(at, { ...deps(manager), self: "uid-parent" });
    assert.deepEqual(inside, { kind: "inside", agent: "parent" });
    assert.deepEqual(manager.order, []);
    // The update of a person ended after the child went to sleep, and the parent goes on with it.
    manager.afterSleep = (name) => { if (name === "child") manager.agents.get("parent")!.busy = "is in a turn (working)"; };
    await restAgents(at, deps(manager, () => true));
    const again = await restAgents(at, { ...deps(manager, undefined, false), self: "uid-parent" });
    const lines = restStayLines(staying(at), again as Extract<typeof again, { kind: "inside" }>, readRestRecord(at));
    assert.equal(lines[0], "The agent host for lab stays on 9.9.8. parent runs this update, and it would have to go to sleep for it. Run `cotal update` in a terminal outside the agents of this agent host.");
    assert.match(lines[1]!, /put child to sleep/);
    check("an update that one of the agents runs itself ends at once, also when it goes on from a record");
  }
  {
    const at = host(), manager = new StandIn();
    manager.add("first");
    manager.add("task", { never: "is a once seat and cannot sleep; let its task finish or stop it instead" });
    const rest = await restAgents(at, deps(manager));
    assert.equal(rest.kind, "cannot");
    assert.deepEqual(manager.order, []);
    assert.equal(restStayLines(staying(at), rest as Extract<typeof rest, { kind: "cannot" }>, undefined)[1], "  task is a once seat and cannot sleep; let its task finish or stop it instead");
    assert.equal((await restAgents(at, { ...deps(manager), reopens: async () => false })).kind, "cannot");
    check("one agent that can never sleep, or that the new version could not wake, keeps all awake");
    delete manager.agents.get("task")!.never;
    manager.agents.get("task")!.busy = "has no record: imperative launch options have no non-secret durable source (model)";
    const options = await restAgents(at, deps(manager));
    assert.deepEqual([options.kind, manager.order], ["cannot", []]);
    assert.equal(restStayLines(staying(at), options as Extract<typeof options, { kind: "cannot" }>, undefined)[1], "  task was started with launch options that the running agent host does not keep, so it cannot come back with them after a sleep");
    check("an update from a version that kept no launch options does not wait for an agent that was started with some");
    delete manager.agents.get("task")!.busy;
    manager.add("child", { startedBy: "first" });
    manager.afterSleep = () => { manager.agents.get("first")!.never = "was handed to another program and cannot sleep"; };
    const later = await restAgents(at, deps(manager, undefined, false));
    assert.equal(later.kind, "cannot");
    const lines = restStayLines(staying(at), later as Extract<typeof later, { kind: "cannot" }>, readRestRecord(at));
    assert.match(lines.join("\n"), /put task and child to sleep .+\n  Waiting since .+: first was handed to another program and cannot sleep\nThe update can't go on while that agent runs\. To restart the agent host, which ends the agents that still run: `cd .+ && cotal down`, then start it again the way you started it and run `cotal update`\./);
    assert.ok(!lines.some((line) => line.includes("--now")));
    check("an agent that can't sleep any more ends the update also after others went to sleep, and names all of them");
  }
  {
    const manager = new StandIn();
    manager.add("first", { background: "unknown" });
    manager.add("second", { terminals: 1 });
    manager.runs = [{ runId: "run-1", state: "running" }, { runId: "run-0", state: "completed" }];
    const asked = deps(manager, (wait) => { if (wait === 1) manager.agents.get("second")!.terminals = 0; if (wait === 2) manager.runs = []; });
    assert.deepEqual(await restAgents(host(), asked), { kind: "asleep" });
    assert.ok(asked.lines.includes("  second has a terminal attached to it") && asked.lines.includes("  workflow run run-1 is in progress") && !asked.lines.some((line) => line.includes("run-0")));
    check("an attached terminal and a workflow run in progress are waited for");
    assert.equal(asked.lines.at(-1), "The update cannot see whether first runs a command in the background. Such a command ends when the agent goes to sleep.");
    check("where background commands are not known, the update says so before the first sleep");
  }
  {
    const asked: boolean[] = [];
    const runtime = { out: () => {}, cutoverLegacyManagers: async (_target: unknown, _version: string, _out: unknown, rest: boolean) => { asked.push(rest); return { ok: true }; } } as unknown as UpdateRuntime;
    await updateServices(runtime, {}, "9.9.9", false);
    await updateServices(runtime, {}, "9.9.9", true);
    assert.deepEqual(asked, [true, false]);
    check("a self-update, the background one too, puts no agent to sleep");
  }
  {
    const at = host();
    writeFileSync(recordFile(at), "{");
    assert.throws(() => readRestRecord(at), /could not be read: .*update-rest/);
    check("a record that cannot be read is named and never taken for none");
    assert.equal(managerStack(at), "unrecorded");
    writeFileSync(stackJournalPath(at.root), "{}");
    assert.equal(managerStack(at), "unrecorded");
    check("a folder without a readable stack record gets the words for a stack without one");
    assert.match(silentManagerLine(at, "the sign-in was refused"), /^The agent host for lab could not be asked \(the sign-in was refused\) when the update came to it, so it stays on its earlier version\./);
    assert.match(silentManagerLine(at), /^The agent host for lab did not answer when the update came to it,/);
    check("a sign-in that failed is not reported as silence");
    const asked: string[] = [], answering = (reply: ManagerReply | Error) => async (command: string): Promise<ManagerReply> => { asked.push(command); if (reply instanceof Error) throw reply; return reply; };
    assert.equal(await moveRight(answering({ ok: false, error: "refused by the broker", code: "permission-denied" })), "denied");
    assert.equal(await moveRight(answering({ ok: false, error: "the current grant does not carry admin", code: "permission-denied", answered: true })), "denied");
    assert.equal(await moveRight(answering({ ok: false, error: "preservation attempt 1 is not the active manager attempt", answered: true })), "may");
    check("the Manager's own answer shows whether this sign-in may move it");
    assert.equal(await moveRight(answering({ ok: false, error: "no manager answered", code: "deadline-exceeded", unanswered: true })), "unknown");
    assert.equal(await moveRight(answering({ ok: false, error: "the broker refused all 4 attempts", unanswered: false })), "unknown");
    assert.equal(await moveRight(answering(new Error("no answer"))), "unknown");
    assert.deepEqual(new Set(asked), new Set(["abortPreservation"]));
    check("a request that got no answer from the Manager is not taken for a yes");
    const staying: StayingManager = { ...at, oldVersion: "0.253.0", stack: "recorded", localKey: false, packaged: false };
    const denied = noMoveLines(staying, "denied", false, false);
    assert.match(denied[0]!, /^The agent host for lab stays on 0\.253\.0\. Moving it needs the `admin` scope in this space, which your grant does not have\./);
    assert.match(denied[1]!, /`admin` added to its `--scope`\. That replaces the whole grant, .* Then run `cotal update` again\.$/);
    assert.deepEqual(noMoveLines(staying, "unknown", false, false), ["The agent host for lab stays on 0.253.0. It did not answer when the update asked whether it may move it, so the update changed nothing there. Run `cotal update` again."]);
    check("a missing scope and a check without an answer read differently");
    const folderStep = `cd ${shellPath(at.root)} && cotal down`, wakes = "That wakes the agents an update had put to sleep. `cotal down` ends an agent that is not asleep.";
    assert.equal(denied[2], `To restart it instead, which ends its agents: \`${folderStep} --with-agents --yes --space lab && cotal up --space lab\``);
    assert.equal(noMoveLines(staying, "denied", false, true)[2], `To restart it instead: \`${folderStep} --space lab && cotal up --space lab\`. ${wakes}`);
    assert.equal(noMoveLines({ ...staying, stack: "unrecorded" }, "denied", false, true)[2], `To restart it instead: \`${folderStep}\`, then start it again the way you started it and run \`cotal update\`. ${wakes}`);
    assert.deepEqual([noMoveLines(staying, "denied", true, false), denied, noMoveLines(staying, "denied", false, true), noMoveLines(staying, "denied", true, true)].map(([first]) => first!.split("does not have.")[1]), [
      " Its agents keep working.", " Its agents keep working, but no new agent can start there until it restarts.", " No new agent can start there until it restarts.", "",
    ]);
    check("where an update left agents asleep, the restart it names keeps them");
    const elsewhere = `\`cd ${shellPath(at.root)} && cotal manager restart --with-agents --yes --space lab\``;
    assert.equal(noMoveLines({ ...staying, stack: "remote" }, "denied", false, true)[2], `To restart it instead, which ends its agents, the sleeping ones too: ${elsewhere}`);
  }
  {
    process.env.COTAL_HOME = join(folder, "home");
    const hosted: RestHost = { space: "lab", root: daemonManagerRoot("lab", homeCotalDir()), targetVersion: "9.9.9" }, stack = host();
    mkdirSync(dirname(recordFile(hosted)), { recursive: true });
    assert.equal(serviceMovesLine(hosted), undefined);
    for (const at of [hosted, stack]) writeFileSync(recordFile(at), "{}");
    assert.equal(serviceMovesLine(hosted), "The background service is moving the agent host for lab to Cotal 9.9.9 and has put its agents to sleep for that. It wakes them by itself. `cotal daemon status` shows how it goes.");
    assert.equal(serviceMovesLine(stack), undefined, "the record of a stack is the update's own");
    check("agents that the background service has asleep for a move are left to it");
    recordMesh({
      space: "lab", server: "nats://127.0.0.1:9", mode: "user", root: stack.root, origin: "manual", ts: new Date(0).toISOString(),
      userAuth: { provider: "cotal", idp: { url: "https://idp.example.test", issuer: "https://idp.example.test", audience: "cotal-mesh" }, remote: true, sentinelCredsPath: join(folder, "sentinel.creds") },
    });
    const lines = restingLines({ v: 1, space: "lab", targetVersion: "9.9.9", agents: [{ name: "first", lifecycleUid: "uid-first", round: 0, askedAt: 1 }], waitingFor: [{ agent: "second", reason: "second cannot sleep", never: true, since: 1 }] }, stack.root);
    assert.ok(lines.includes(`The update can't go on while that agent runs. To restart the agent host, which ends its agents, the sleeping ones too: \`cd ${shellPath(stack.root)} && cotal manager restart --with-agents --yes --space lab\``), lines.join("\n"));
    check("in a space that signs in elsewhere, the restart it names is said to end the sleeping agents too");
  }
} finally { rmSync(folder, { recursive: true, force: true }); }
emitSentinel({ passed: counted.cells(), failed: 0 });
