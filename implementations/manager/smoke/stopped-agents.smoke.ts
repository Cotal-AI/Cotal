/**
 * An agent whose Manager ended before it could prove that the agent's program did (`src/stopped-agents.ts`). The next Manager
 * proves it from what the first one wrote down, and ends the program where its stop had been ordered.
 *
 * The programs are real processes. There is no broker: the Managers are real objects, the service's answers are stand-ins, and
 * so is the terminal program that holds the tabs. The same over a real stack is `smoke:manager-ended-early:live`.
 *
 * Run: pnpm smoke:stopped-agents
 */
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { mintLifecycleUid, newIdentity, pinProcess, principalKey, reapTabAgent, type AgentHandle, type PinnedProcess, type RuntimeReference } from "@cotal-ai/core";
import { createSuite, privateUserHome, skipSuite } from "@cotal-ai/smoke-kit";
import { Manager, type FreeSlotCause, type ManagedAgent, type ManagerOptions } from "../src/manager.js";
import { beginSeatEnding, bindSeatEnding, matchingSeatEnding } from "../src/seat-ending.js";
import { launchEvidence } from "../src/runtime/stopped-processes.js";
import { readSeatRecord, writeSeatRecord, writeReleasedSeatReference } from "../src/resume.js";

if (process.platform === "win32") skipSuite("a tab agent's process is not recorded on Windows");

const { check, finish, passed, failed } = createSuite();
const CELLS = 36;
const space = "stopped-agents", owner = `u_${"a".repeat(26)}`;
const home = privateUserHome();
process.env.COTAL_HOME = home.dir;
const roots: string[] = [], children: ChildProcess[] = [], groups: number[] = [], logs: string[] = [];
const say = console.error;
console.error = (...args: unknown[]) => { logs.push(args.join(" ")); };

const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(seen: () => boolean, ms: number): Promise<boolean> {
  for (const end = Date.now() + ms; !seen() && Date.now() < end;) await sleep(50);
  return seen();
}
/** A program in a process group of its own, as a terminal program starts it. */
async function program(script = "exec sleep 600"): Promise<PinnedProcess> {
  const child = spawn("/bin/sh", ["-c", script], { detached: true, stdio: "ignore" });
  children.push(child);
  groups.push(child.pid!);
  await sleep(100);
  return pinProcess(child.pid!)!;
}
const kill = async (pid: number): Promise<void> => { process.kill(pid, "SIGKILL"); await until(() => !alive(pid), 5_000); };

/** A Manager as it is after its start, without the connections that start opens. */
class StartedManager extends Manager {
  signedIn(instanceId: string): this {
    this.userMode = true;
    this.managerInstanceId = instanceId;
    this.managerServeIdentity = newIdentity();
    return this;
  }
  /** What a start does before it registers with the service, and after. */
  loadPending(): this { this["retirement"].pending.load(); return this; }
  startPending(): this { this["retirement"].pending.start(); return this; }
  /** It ends here, as a killed one does: nothing of its later work happens. */
  end(): void { this["retirement"].pending.stop(); }
  holds(name: string): boolean { return this["retirement"].hasHold(name); }
  put(agent: ManagedAgent): void { this.agents.set(agent.name, agent); }
  free(agent: ManagedAgent, cause: FreeSlotCause): void { this["freeSlot"](agent, false, cause); }
}

/** One computer with one space. Its Managers share the workspace, the instance ID and the service, which confirms every retirement. */
class Computer {
  readonly root = (roots.push(mkdtempSync(join(tmpdir(), "cotal-stopped-agents-"))), roots.at(-1)!);
  readonly instanceId = mintLifecycleUid();
  readonly records = join(this.root, ".cotal", "seat-records", space);
  readonly stopped = join(this.root, ".cotal", "stopped-agents", space);
  /** The tabs that were closed. */
  readonly closed: string[] = [];

  manager(): StartedManager {
    const remoteAuthority = { space, instanceId: this.instanceId, owner, prepareAgentRetirement: async () => {} } as unknown as NonNullable<ManagerOptions["remoteAuthority"]>;
    const manager = new StartedManager({ space, servers: "nats://127.0.0.1:1", runtime: "pty", workspaceRoot: this.root, remoteAuthority }).signedIn(this.instanceId);
    const retirement = manager["retirement"];
    retirement.driveRetirement = async (a) => retirement.confirmRetirement(a);
    manager["recordedRuntime"] = async (kind) => ({ kind, streamsTerminal: false, spawn: () => { throw new Error("not here"); },
      reap: (reference: RuntimeReference) => reapTabAgent(kind, reference, (tab) => { this.closed.push(tab); }) }) as unknown as Awaited<ReturnType<StartedManager["recordedRuntime"]>>;
    return manager;
  }
  /** An agent in a tab of `kind`, or with `pty` in the Manager's own terminal, whose handle has only the process ID. A stop asks
   *  nothing of its program here, so the program outlives the Manager that stops it. */
  run(manager: StartedManager, name: string, pinned: PinnedProcess | undefined, kind = "herdr"): ManagedAgent {
    const id = kind === "tmux" ? "4242.@1.%1" : `tab-${name}.${pinned?.pid}.${pinned?.group}.${pinned?.start}.${pinned?.boot}`;
    const handle: AgentHandle = { name, kind, reference: { kind, id }, ...(pinned ? kind === "pty" ? { pid: pinned.pid } : { program: pinned } : {}), status: () => "running", stop: () => {},
      waitForExit: () => new Promise<void>(() => {}), interrupt: () => {}, attach: () => { throw new Error("not attachable"); } };
    const agent = { name, agent: "pi", id: principalKey(owner, name).key, lifecycleUid: mintLifecycleUid(), userOwner: owner, spawner: "operator", startedAt: Date.now(), handle,
      launch: { source: { kind: "persona", ref: name }, allowSubscribe: [] } } as unknown as ManagedAgent;
    manager.put(agent);
    return agent;
  }
  /** A Manager that stops one agent and ends before it can prove anything. */
  leave(name: string, pinned: PinnedProcess | undefined, { kind = "herdr", cause = { kind: "stopped-requested", requester: `${owner}.cli` } as FreeSlotCause } = {}): string {
    const manager = this.manager(), agent = this.run(manager, name, pinned, kind);
    manager.free(agent, cause);
    manager.end();
    return agent.lifecycleUid;
  }
  next(): StartedManager { return this.manager().loadPending().startPending(); }
  files(): string[] { return [this.records, this.stopped].flatMap((dir) => existsSync(dir) ? readdirSync(dir) : []).sort(); }
  file(uid: string): string { return join(this.stopped, `${uid}.json`); }
  read(uid: string): Record<string, unknown> & { program?: Record<string, unknown>; reference?: Record<string, unknown> } { return JSON.parse(readFileSync(this.file(uid), "utf8")); }
  change(uid: string, change: (value: Record<string, unknown>) => void): void {
    const value = this.read(uid);
    change(value);
    writeFileSync(this.file(uid), JSON.stringify(value), { mode: 0o600 });
  }
}
/** The next Manager looks at once and again after 1 s and 3 s. This waits past those looks. */
const LOOKS_MS = 4_500;

try {
  {
    // What the service on this computer hears about the kept agents whose process ended.
    const computer = new Computer(), manager = computer.manager(), at = Date.parse("2026-12-31T10:00:00.000Z"), startedAt = new Date(at).toISOString();
    const keep = (name: string, record: object) => manager["sleepComponent"].asleep.set(name, { name, record: { state: "asleep", agent: { startedAt, identity: { lifecycleUid: `uid_${name}` } }, ...record } } as never);
    keep("killed", { stopped: { at: at + 1_000, reason: "killed", signal: "SIGKILL" } });
    keep("ended", { stopped: { at: at + 3_000, reason: "exited", exitCode: 0 } });
    keep("found-gone", { stopped: { at: at + 2_000, reason: "exited" } });
    keep("resting", {});
    keep("waking", { state: "waking", stopped: { at, reason: "killed" } });
    keep("running", { stopped: { at, reason: "killed" } });
    computer.run(manager, "running", undefined);
    const rows = manager.hostedEndings(), row = (name: string, seconds: number, reason?: string) => ({ name, lifecycleUid: `uid_${name}`, startedAt, endedAt: new Date(at + seconds * 1_000).toISOString(), ...(reason ? { reason } : {}) });
    check("the service hears which kept agents ended, newest first, with a reason only where it was seen, and of no resting or running one",
      JSON.stringify(rows) === JSON.stringify({ ended: [row("ended", 3, "exited"), row("found-gone", 2), row("killed", 1, "killed")] }), rows);
    manager["preservationComponent"]["releasedAdoptions"].set("builder", { key: "[]", retryAt: 0, failures: 0, refused: false });
    check("while the Manager still takes agents back it says so", manager.hostedEndings().takingBack === true);
  }
  {
    const computer = new Computer(), pinned = await program(), name = "ordered", uid = computer.leave(name, pinned);
    const { root, instanceId } = computer, hash = "0".repeat(64);
    const file = (part: string) => ({ kind: "file" as const, path: join(root, part), sha256: hash });
    writeSeatRecord(root, { version: "cotal-seat-record/v1", instanceId, crashes: [], ...launchEvidence({ pid: pinned.pid }), agent: {
      space, name, identity: { mode: "user", owner, actor: name, lifecycleUid: uid, actorToken: file("actor"),
        sentinelCredential: file("sentinel"), health: { kind: "file", path: join(root, "health") } },
      launch: { connector: "pi", runtime: "herdr", cwd: root, events: false, allowSubscribe: [],
        source: { kind: "persona", ref: name, configPath: join(root, "persona"), configSha256: hash } },
      dependencies: [], spawner: "operator", startedAt: new Date().toISOString(),
    } });
    bindSeatEnding(beginSeatEnding(root, space, instanceId, uid, false), root, space, name, uid);
    const state = () => matchingSeatEnding(root, space, name, instanceId, uid)?.row.state;
    const before = state(), next = computer.manager().loadPending(), retirement = next["retirement"];
    let atExit: ReturnType<typeof state>;
    const exited = retirement.seatExited.bind(retirement);
    retirement.seatExited = target => { atExit = state(); exited(target); };
    next.startPending();
    const freed = await until(() => !next.holds(name), 20_000);
    next.end();
    const later = computer.next();
    check("a successor finishes the ordered stop as requested and leaves no seat to recover on the next start",
      before === "running" && atExit === "requested" && freed && !alive(pinned.pid) && !readSeatRecord(root, space, name) && !later.holds(name),
      { before, atExit, freed });
    later.end();
  }
  for (const kind of ["herdr", "tmux"]) {
    const computer = new Computer(), pinned = await program(), uid = computer.leave("builder", pinned, { kind }), left = computer.files(), written = computer.read(uid), text = JSON.stringify(written), said = logs.length;
    check(`${kind}: with the unproved retirement the Manager writes down the program and its terminal, and no path or command`, left.join() === [`${uid}.retirement`, `${uid}.json`].sort().join()
      && written.program?.pid === pinned.pid && written.reference?.kind === kind && !text.includes("sleep") && !text.includes(computer.root) && alive(pinned.pid), { left, written });
    const next = computer.next();
    const freed = await until(() => !next.holds("builder"), 20_000);
    check(`${kind}: the next Manager ends the program, and then the name is free and no file is left`, freed && !alive(pinned.pid) && computer.files().length === 0, { freed, alive: alive(pinned.pid), files: computer.files() });
    check(`${kind}: ${kind === "tmux" ? "it asks nothing of tmux, which closes the pane itself" : "it closes the agent's tab"}`, computer.closed.join() === (kind === "tmux" ? "" : "tab-builder"), computer.closed);
    check(`${kind}: it says so once, with the agent and the runtime`, logs.slice(said).filter((line) => line.includes("the stop was finished now")).length === 1
      && logs.slice(said).some((line) => line.includes("builder:") && line.includes(`program in ${kind} ended`) && line.includes(uid)), logs.slice(said));
    next.end();
  }
  {
    const computer = new Computer(), pinned = await program(), uid = computer.leave("builder", pinned, { cause: "session-bind-failed" }), written = computer.read(uid), next = computer.next();
    await sleep(LOOKS_MS);
    check("an agent that nobody stopped on purpose is not ended, and its name stays taken", written.reference === undefined && alive(pinned.pid) && computer.closed.length === 0 && next.holds("builder"), { written, closed: computer.closed });
    check("the way out it names is to end the process, not to delete a file", logs.at(-1)!.includes("NEXT: end the process") && !logs.at(-1)!.includes("delete"), logs.at(-1));
    await kill(pinned.pid);
    check("once its program ended the name is free and no file is left", await until(() => !next.holds("builder"), 20_000) && computer.files().length === 0, computer.files());
    next.end();
  }
  {
    const computer = new Computer(), pinned = await program();
    const uid = computer.leave("builder", pinned);
    await kill(pinned.pid);
    const next = computer.next();
    check("a program that ended in between is proved without closing a tab", await until(() => !next.holds("builder"), 10_000) && computer.closed.length === 0 && !computer.files().some((file) => file.startsWith(uid)), computer.closed);
    next.end();
  }
  {
    const computer = new Computer(), pinned = await program(), uid = computer.leave("builder", pinned, { kind: "pty" }), written = computer.read(uid), next = computer.next();
    check("own terminal: the Manager writes down the program that it started, and no terminal", written.program?.pid === pinned.pid && written.program.start === pinned.start && written.reference === undefined, written);
    await sleep(LOOKS_MS);
    check("own terminal: a program that goes on is not ended, and the name stays taken", alive(pinned.pid) && computer.closed.length === 0 && next.holds("builder"));
    await kill(pinned.pid);
    check("own terminal: the name is free after it ended, and no file is left", await until(() => !next.holds("builder"), 20_000) && computer.files().length === 0, computer.files());
    next.end();
  }
  {
    const computer = new Computer(), pinned = await program();
    computer.leave("builder", pinned, { kind: "pty" });
    await kill(pinned.pid);
    const next = computer.next();
    check("own terminal: a program that ended with its Manager is proved at once, and no file is left", await until(() => !next.holds("builder"), 10_000) && computer.files().length === 0, computer.files());
    next.end();
  }
  {
    // The agent's own program ends, and something it had started goes on in its group.
    const computer = new Computer(), pinned = await program("sleep 600 & echo started; wait");
    computer.leave("builder", pinned);
    await kill(pinned.pid);
    const next = computer.next(), group = (): boolean => { try { process.kill(-pinned.group, 0); return true; } catch { return false; } };
    await sleep(LOOKS_MS);
    check("where only something else of its group still runs, nothing is signalled, the tab stays open and the name stays taken", group() && computer.closed.length === 0 && next.holds("builder"), { group: group(), closed: computer.closed });
    process.kill(-pinned.group, "SIGKILL");
    check("the name is free after that ended too", await until(() => !next.holds("builder"), 20_000));
    next.end();
  }
  for (const [what, damage] of [
    ["no file", (computer: Computer, uid: string) => rmSync(computer.file(uid))],
    ["a damaged file", (computer: Computer, uid: string) => writeFileSync(computer.file(uid), "{", { mode: 0o600 })],
    ["a file that others can read", (computer: Computer, uid: string) => chmodSync(computer.file(uid), 0o644)],
    ["a file with a field it does not know", (computer: Computer, uid: string) => computer.change(uid, (value) => { value.more = true; })],
    ["a file of another lifecycle", (computer: Computer, uid: string) => computer.change(uid, (value) => { value.lifecycleUid = mintLifecycleUid(); })],
    ["a file of another computer", (computer: Computer, uid: string) => computer.change(uid, (value) => { value.host = "another-computer"; value.boot = "0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f"; })],
  ] as const) {
    const computer = new Computer(), pinned = await program(), uid = computer.leave("builder", pinned);
    damage(computer, uid);
    const next = computer.next();
    await sleep(1_500);
    check(`${what} proves nothing: the program goes on and the name stays taken`, alive(pinned.pid) && computer.closed.length === 0 && next.holds("builder"), { closed: computer.closed });
    next.end();
  }
  {
    const computer = new Computer(), pinned = await program(), uid = computer.leave("builder", pinned), earlier = "0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f";
    computer.change(uid, (value) => { value.boot = earlier; (value.program as Record<string, unknown>).boot = earlier; });
    const next = computer.next();
    check("after a boot of this computer the name is free, and a program with the same number is not touched", await until(() => !next.holds("builder"), 10_000) && alive(pinned.pid) && computer.closed.length === 0 && computer.files().length === 0, computer.files());
    next.end();
  }
  {
    const computer = new Computer(), pinned = await program(), uid = computer.leave("builder", pinned);
    computer.change(uid, (value) => { (value.program as Record<string, unknown>).start = "1"; });
    const next = computer.next();
    check("where the number belongs to another program now the name is free, and that program is not touched", await until(() => !next.holds("builder"), 10_000) && alive(pinned.pid) && computer.closed.length === 0);
    next.end();
  }
  {
    const computer = new Computer(), pinned = await program(), uid = computer.leave("builder", pinned), next = computer.manager().loadPending();
    rmSync(join(computer.records, `${uid}.retirement`));
    next.startPending();
    await sleep(LOOKS_MS);
    check("nothing is ended once the retirement is gone from the disk", alive(pinned.pid) && computer.closed.length === 0);
    next.end();
  }
  for (const how of ["runs", "takes back"]) {
    const computer = new Computer(), pinned = await program();
    computer.leave("builder", pinned);
    const next = computer.manager().loadPending();
    if (how === "runs") computer.run(next, "other", pinned);
    else writeReleasedSeatReference(computer.root, space, "other", { version: "cotal-released-seat/v1", lifecycleUid: mintLifecycleUid(), kind: "herdr", id: `tab-builder.${pinned.pid}.${pinned.group}.${pinned.start}.${pinned.boot}` });
    next.startPending();
    await sleep(LOOKS_MS);
    check(`nothing is ended while an agent that this Manager ${how} has the same program`, alive(pinned.pid) && computer.closed.length === 0 && next.holds("builder"));
    next.end();
  }
  {
    // A Manager that ended between two of the three steps at the end of a retirement.
    const computer = new Computer(), pinned = await program(), uid = computer.leave("builder", pinned), retirement = join(computer.records, `${uid}.retirement`);
    await kill(pinned.pid);
    writeFileSync(retirement, JSON.stringify({ ...JSON.parse(readFileSync(retirement, "utf8")) as object, exited: true }), { mode: 0o600 });
    const next = computer.next();
    check("after a crash that left the proof and the file, the next Manager finishes and leaves neither", await until(() => !next.holds("builder"), 10_000) && computer.files().length === 0, computer.files());
    next.end();
  }
  {
    // Its retirement can't be written down here, so what is on disk is what the Manager writes before it.
    const computer = new Computer(), pinned = await program(), manager = computer.manager(), agent = computer.run(manager, "builder", pinned);
    mkdirSync(join(computer.records, `${agent.lifecycleUid}.retirement`, "in the way"), { recursive: true });
    manager.free(agent, { kind: "stopped-requested", requester: `${owner}.cli` });
    check("the program is written down before the retirement, so a Manager that is killed in between leaves no retirement without it", existsSync(computer.file(agent.lifecycleUid)) && computer.read(agent.lifecycleUid).program?.pid === pinned.pid, computer.files());
    manager.end();
  }
  {
    const computer = new Computer(), pinned = await program(), uid = computer.leave("builder", pinned);
    rmSync(join(computer.records, `${uid}.retirement`));
    mkdirSync(join(computer.stopped, "kept"));
    const next = computer.manager().loadPending();
    check("a file without its retirement goes at the start, its program is not touched, and nothing else there is", computer.files().join() === "kept" && alive(pinned.pid) && !next.holds("builder"), computer.files());
    next.end();
  }
  {
    const computer = new Computer(), uid = computer.leave("builder", undefined), next = computer.next();
    await sleep(1_500);
    check("control: without a pinned program nothing is written down, and the name stays taken as before", computer.files().join() === `${uid}.retirement` && next.holds("builder") && logs.at(-1)!.includes(`delete ${uid}.retirement`), computer.files());
    next.end();
  }
} finally {
  console.error = say;
  for (const group of groups) try { process.kill(-group, "SIGKILL"); } catch { /* it ended */ }
  for (const root of roots) rmSync(root, { recursive: true, force: true });
  home.restore();
}
check(`all ${CELLS} checks of this suite ran`, passed() + failed() === CELLS, { passed: passed(), failed: failed() });
finish();
