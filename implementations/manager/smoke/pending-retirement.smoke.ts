/**
 * The retirement of a stopped agent on a signed-in space (`src/retirement.ts`). No broker and no process:
 * the Managers are real objects, and the service's answers are stand-ins.
 *
 * Run: pnpm smoke:pending-retirement
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock } from "node:test";
import { createSpaceAuth, mintLifecycleUid, newIdentity, principalKey, type AgentHandle, type SpaceAuth } from "@cotal-ai/core";
import { createSuite, privateUserHome } from "@cotal-ai/smoke-kit";
import { agentLifecycleSecretFilePaths, agentSecretKeyForFile, userAuthStateDir, workspaceSecretStore } from "@cotal-ai/workspace";
import { findManagedActor } from "../../auth/src/ledger.js";
import { cotalAuthProvider } from "../../auth/src/provider.js";
import { ensureCalloutAuth } from "../../auth/src/store.js";
import { Manager, type ManagedAgent, type ManagerOptions } from "../src/manager.js";
import { preservationOf } from "../src/preservation.js";
import { checkSeatRecordLaunch, HeldSeatRecordError, readReleasedSeatReference, readSeatRecord, writeAsleepSeatRecord, writeEndedSeatRecord, writeReleasedSeatReference, writeSeatRecord, type AsleepSeatRecord, type SeatRecord } from "../src/resume.js";
import { launchEvidence } from "../src/runtime/stopped-processes.js";
import { beginSeatEnding, bindSeatEnding, requestStop } from "../src/seat-ending.js";
import { retireRecordedSeat } from "../src/sleep-relaunch.js";

const { check, finish } = createSuite();
const space = "pending-retirement", owner = `u_${"a".repeat(26)}`;
const home = privateUserHome();
process.env.COTAL_HOME = home.dir;
const roots: string[] = [];
const workspace = (): string => {
  roots.push(mkdtempSync(join(tmpdir(), "cotal-pending-retirement-")));
  return roots.at(-1)!;
};

/** A Manager as it is after its start, without the connections that start opens. */
class StartedManager extends Manager {
  signedIn(instanceId: string, auth?: SpaceAuth): this {
    this.userMode = true;
    this.auth = auth;
    this.managerInstanceId = instanceId;
    this.managerServeIdentity = newIdentity();
    return this;
  }
  /** What a start does before it registers with the service, and after. */
  loadPending(): this { this["bootComponent"]["resumeStopped"](); return this; }
  startPending(): this { this["retirement"].pending.start(); return this; }
  listed(): Map<string, ManagedAgent> { return this.agents; }
  /** Free the slot of a running agent whose process ended. */
  trackStoppedForTest(uid: string, owner: string): void {
    const agent = { name: "builder", agent: "pi", id: principalKey(owner, "builder").key, lifecycleUid: uid, userOwner: owner, spawner: "operator", startedAt: Date.now(),
      handle: { name: "builder", kind: "tmux", status: () => "exited", stop: () => {}, waitForExit: async () => {} }, launch: { source: { kind: "persona", ref: "builder" }, allowSubscribe: [] } } as unknown as ManagedAgent;
    this.agents.set("builder", agent);
    this["stopAndTrack"](agent, { kind: "stopped-shutdown" });
  }
}

const secret = "pending-retirement-fixture", hour = 3_600_000;
/** `refused` turns down the first of the service's two steps. `unconfirmed` accepts it and answers the second without
 *  confirming, as for a registration that ended, a refusal or a newer agent. */
type Answer = "away" | "refused" | "unconfirmed" | "retired";

/** A hosted space with one computer. Its Managers share a workspace, an instance ID and the service. */
class Computer {
  readonly root = workspace();
  readonly instanceId = mintLifecycleUid();
  readonly store = workspaceSecretStore(this.root);
  readonly records = join(this.root, ".cotal", "seat-records", space);
  answer: Answer = "away";
  /** What the service answers for one lifecycle, where it differs. */
  readonly answers = new Map<string, Answer>();
  /** The lifecycles the service was asked to retire, with the time. */
  readonly asked: { uid: string; at: number }[] = [];

  manager(account = owner, instanceId = this.instanceId): StartedManager {
    const remoteAuthority = { space, instanceId, owner: account, prepareAgentRetirement: async ({ target }: { target: { lifecycleUid: string } }) => {
      this.asked.push({ uid: target.lifecycleUid, at: Date.now() });
      const answer = this.answers.get(target.lifecycleUid) ?? this.answer;
      if (answer === "away") throw Object.assign(new Error("the service is away"), { status: 503 });
      if (answer === "refused") throw Object.assign(new Error("the service refused"), { status: 409 });
    } } as unknown as NonNullable<ManagerOptions["remoteAuthority"]>;
    const manager = new StartedManager({ space, servers: "nats://127.0.0.1:1", runtime: "pty", workspaceRoot: this.root, remoteAuthority }).signedIn(instanceId);
    const retirement = manager["retirement"];
    retirement.driveRetirement = async (a) => (this.answers.get(a.lifecycleUid) ?? this.answer) === "unconfirmed" ? retirement.pending.answered(a) : retirement.confirmRetirement(a);
    return manager;
  }

  secrets(name: string, uid: string): string[] {
    const { actorToken, sentinelCreds } = agentLifecycleSecretFilePaths(this.root, space, name, uid);
    return [actorToken, sentinelCreds];
  }

  /** The files a started agent leaves on this computer. */
  async seed(name: string, uid = mintLifecycleUid(), actorOwner = owner): Promise<string> {
    const [actorToken, sentinelCreds] = this.secrets(name, uid);
    for (const path of [actorToken, sentinelCreds]) await this.store.put(agentSecretKeyForFile(path, space), secret);
    const file = (path: string) => ({ kind: "file" as const, path, sha256: "a".repeat(64) }), configPath = join(this.root, `${name}.md`);
    writeSeatRecord(this.root, { version: "cotal-seat-record/v1", instanceId: this.instanceId, crashes: [], agent: { space, name,
      identity: { mode: "user", owner: actorOwner, actor: name, lifecycleUid: uid, actorToken: file(actorToken), sentinelCredential: file(sentinelCreds), health: { kind: "file", path: `${actorToken}.health` } },
      launch: { connector: "pi", runtime: "tmux", cwd: this.root, source: { kind: "persona", ref: name, configPath, configSha256: "a".repeat(64) }, allowSubscribe: [], events: false },
      dependencies: [configPath], spawner: "operator", startedAt: new Date().toISOString() } });
    return uid;
  }

  /** An agent `manager` runs. Its process ends when it is stopped, or with `lingers` only when `end` is called. With
   *  `givesUp` a wait for the exit fails while the process runs, as a runtime's wait does after its limit. */
  async run(manager: StartedManager, name: string, lingers = false, givesUp = false): Promise<{ agent: ManagedAgent; uid: string; end: () => void }> {
    const uid = await this.seed(name);
    let running = true, end!: () => void;
    const ended = new Promise<void>((done) => { end = () => { running = false; done(); }; });
    const handle: AgentHandle = { name, kind: "tmux", status: () => running ? "running" : "exited", stop: () => { if (!lingers) end(); },
      waitForExit: () => givesUp && running ? Promise.reject(new Error("the process did not exit in time")) : ended, interrupt: () => {}, attach: () => { throw new Error("not attachable"); } };
    const agent = { name, agent: "pi", id: principalKey(owner, name).key, lifecycleUid: uid, userOwner: owner, spawner: "operator", startedAt: Date.now(), handle,
      launch: { source: { kind: "persona", ref: name }, allowSubscribe: [] } } as unknown as ManagedAgent;
    manager.listed().set(name, agent);
    return { agent, uid, end };
  }

  stop(manager: StartedManager, agent: ManagedAgent): void {
    manager["stopAndTrack"](agent, { kind: "stopped-shutdown" });
  }

  files(): string[] { return existsSync(this.records) ? readdirSync(this.records).sort() : []; }
  /** The file an earlier Manager left for a stopped agent. */
  leave(name: string, uid = mintLifecycleUid(), exited = true, actorOwner = owner): string {
    mkdirSync(this.records, { recursive: true, mode: 0o700 });
    writeFileSync(join(this.records, `${uid}.retirement`), JSON.stringify({ version: "cotal-pending-retirement/v1", space, instanceId: this.instanceId, account: owner,
      name, owner: actorOwner, actor: name, lifecycleUid: uid, exited }), { mode: 0o600 });
    return uid;
  }
  /** What a Manager's stop leaves beside the seat record of an agent that goes on running. */
  release(name: string, lifecycleUid: string): void {
    writeReleasedSeatReference(this.root, space, name, { version: "cotal-released-seat/v1", lifecycleUid, kind: "tmux", id: "1" });
  }
  pending(uid: string): Record<string, unknown> | undefined {
    const path = join(this.records, `${uid}.retirement`);
    return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown> : undefined;
  }
}

/** Let the clock run in steps of one second, with the work each step starts. */
const settle = async (): Promise<void> => { for (let turn = 0; turn < 40; turn++) await new Promise((done) => setImmediate(done)); };
const pass = async (seconds: number): Promise<void> => {
  await settle();
  for (let second = 0; second < seconds; second++) { mock.timers.tick(1_000); await settle(); }
};

try {
  // A space whose sign-in service runs on this computer.
  const root = workspace(), store = workspaceSecretStore(root), dir = userAuthStateDir(root, space), instanceId = mintLifecycleUid();
  const auth = await createSpaceAuth(space);
  await ensureCalloutAuth(store, { space, operatorSeed: auth.operator.seed, accountPub: auth.account.pub });
  const manager = new StartedManager({ space, servers: "nats://127.0.0.1:1", runtime: "pty", workspaceRoot: root }).signedIn(instanceId, auth);
  const retirement = manager["retirement"];
  retirement.deprovisionBroker = async () => ({}) as Awaited<ReturnType<typeof retirement.deprovisionBroker>>;
  retirement.requestRetirement = async () => {};
  const grant = (actor: string, lifecycleUid: string) => cotalAuthProvider.grantAgent({ store, dir, space, owner, actor, lifecycleUid,
    scope: [], allowSubscribe: [], allowPublish: [], custody: { kind: "local-manager", instanceId } });
  const [older, newer] = [mintLifecycleUid(), mintLifecycleUid()];
  await grant("builder", newer);
  const target = (lifecycleUid: string) => ({ id: principalKey(owner, "builder").key, name: "builder", lifecycleUid, userOwner: owner });
  await retirement.deprovision(target(older));
  check("ending an earlier agent leaves the grant of a newer agent with its name", findManagedActor(dir, owner, "builder")?.lifecycleUid === newer);
  await retirement.deprovision(target(newer));
  check("ending an agent revokes its own grant", findManagedActor(dir, owner, "builder") === undefined);

  // The grant names the Manager that holds it.
  const grantFile = join(dir, "managed-actors", `${owner}.builder.json`), foreign = mintLifecycleUid(), legacy = mintLifecycleUid();
  await cotalAuthProvider.grantAgent({ store, dir, space, owner, actor: "builder", lifecycleUid: foreign, scope: [], allowSubscribe: [], allowPublish: [],
    custody: { kind: "local-manager", instanceId: mintLifecycleUid() } });
  retirement.hold("builder", { opId: "foreign", owner, actor: "builder", target: target(foreign), startedAt: Date.now() });
  await retirement.deprovision(target(foreign));
  retirement.confirmRetirement(target(foreign));
  check("a grant that another Manager holds is left, and the retirement does not count as done", findManagedActor(dir, owner, "builder")?.lifecycleUid === foreign
    && retirement.hasHold("builder") && !!retirement.held("builder")?.lastError?.includes("another Manager"), retirement.held("builder"));
  const undone = await manager["provisionUserAgent"]("builder", { lifecycleUid: foreign, specOwner: owner, spawner: `${owner}.nobody`, subscribe: [], allowSubscribe: [],
    allowPublish: [], capabilities: [], channelMode: { enabled: false } } as unknown as Parameters<StartedManager["provisionUserAgent"]>[1]);
  check("so is it after a refused start, which says so", findManagedActor(dir, owner, "builder")?.lifecycleUid === foreign && "error" in undone && undone.error.includes("another Manager"), undone);
  retirement["retiring"].delete("builder");
  rmSync(grantFile, { force: true });
  await grant("builder", legacy);
  const { custody: _custody, ...untagged } = JSON.parse(readFileSync(grantFile, "utf8")) as Record<string, unknown>;
  writeFileSync(grantFile, JSON.stringify(untagged), { mode: 0o600 });
  await retirement.deprovision(target(legacy));
  check("a grant from before grants named their holder is revoked", findManagedActor(dir, owner, "builder") === undefined);

  // A holder that names no Manager is refused before anything is removed.
  await grant("builder", legacy);
  writeFileSync(grantFile, JSON.stringify(untagged), { mode: 0o600 });
  const nobody = await (async () => cotalAuthProvider.revokeAgent({ dir, owner, actor: "builder", lifecycleUid: legacy, heldBy: { kind: "local-manager", instanceId: "" } }))().catch((e: unknown) => e);
  check("a revoke for a holder that names no Manager fails and leaves such a grant", nobody instanceof Error && findManagedActor(dir, owner, "builder")?.lifecycleUid === legacy, nobody);
  rmSync(grantFile, { force: true });

  // This start is refused before it writes a grant of its own.
  await grant("builder", newer);
  const refused = await manager["provisionUserAgent"]("builder", { lifecycleUid: older, specOwner: owner, spawner: `${owner}.nobody`, subscribe: [], allowSubscribe: [],
    allowPublish: [], capabilities: [], channelMode: { enabled: false } } as unknown as Parameters<StartedManager["provisionUserAgent"]>[1]);
  check("a refused start leaves the grant of another agent with its name", "error" in refused && findManagedActor(dir, owner, "builder")?.lifecycleUid === newer, refused);

  const logs: string[] = [], quiet = mock.method(console, "error", (...args: unknown[]) => { logs.push(args.join(" ")); });
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.UTC(2026, 11, 27) });

  {
    const computer = new Computer(), first = computer.manager().startPending();
    const { agent, uid } = await computer.run(first, "builder");
    computer.stop(first, agent);
    await pass(600);
    const text = JSON.stringify(computer.pending(uid) ?? {});
    check("a stopped agent's retirement is on disk while the service is away", computer.files().join() === `${uid}.retirement` && computer.pending(uid)?.exited === true, computer.files());
    check("it holds no secret and no path", text.includes(uid) && !text.includes(secret) && !/[\\/]/.test(text.replace("cotal-pending-retirement/v1", "")), text);
    check("the name stays taken", first["retirement"].hasHold("builder"));
    check("it is tried again with growing pauses", computer.asked.length === 10 && computer.asked.at(-1)!.at - computer.asked.at(-2)!.at === 300_000, computer.asked);
    check("the same failure is said once", logs.filter((line) => line.includes("is tried again")).length === 1, logs);

    // The Manager restarts while the service is still away.
    first["retirement"].pending.stop();
    const second = computer.manager().loadPending(), before = computer.asked.length;
    await pass(10);
    check("a Manager that starts holds the name, and asks nothing before it is registered", second["retirement"].hasHold("builder") && computer.asked.length === before);
    computer.answer = "retired";
    second.startPending();
    await pass(1);
    check("it finishes the retirement once the service is back", computer.asked.length === before + 1 && computer.asked.at(-1)!.uid === uid && computer.files().length === 0 && !second["retirement"].hasHold("builder"), computer.files());
    check("and removes the agent's secrets", computer.secrets("builder", uid).every((path) => !existsSync(path)));
    await pass(600);
    check("then it asks no more", computer.asked.length === before + 1);
  }
  {
    const computer = new Computer(), manager = computer.manager().startPending();
    const { agent, uid } = await computer.run(manager, "builder");
    computer.stop(manager, agent);
    await pass(5);
    const held = manager["retirement"].hasHold("builder");
    computer.answer = "retired";
    await pass(30);
    check("without a restart the retirement finishes by itself too", held && !manager["retirement"].hasHold("builder") && computer.pending(uid) === undefined);
    manager["retirement"].pending.stop();
  }
  {
    const computer = new Computer(), manager = computer.manager().startPending();
    const { agent, uid, end } = await computer.run(manager, "builder", true);
    computer.stop(manager, agent);
    await pass(1);
    check("the seat record stays while the process may still run", computer.files().join() === [`builder.json`, `${uid}.retirement`].sort().join() && computer.pending(uid)?.exited === false, computer.files());
    end();
    await pass(1);
    check("it goes once the exit is proved", computer.files().join() === `${uid}.retirement` && computer.pending(uid)?.exited === true, computer.files());
    manager["retirement"].pending.stop();
  }
  for (const givesUp of [false, true]) {
    // The service confirms while the process still runs.
    const computer = new Computer(), manager = computer.manager().startPending(), kept = (uid: string) => [`builder.json`, `${uid}.retirement`].sort().join();
    const { agent, uid, end } = await computer.run(manager, "builder", true, givesUp);
    computer.answer = "retired";
    computer.stop(manager, agent);
    await pass(5);
    const before = computer.files().join() === kept(uid) && manager["retirement"].hasHold("builder"), asked = computer.asked.length;
    end();
    await pass(givesUp ? 10 : 1);
    const title = givesUp ? "also when the wait for the exit had given up" : "a confirmed retirement keeps the seat record, its file and the name until the exit is proved";
    check(title, before && asked === 1 && computer.files().length === 0 && !manager["retirement"].hasHold("builder") && computer.asked.length === 1, { before, files: computer.files(), asked: computer.asked });
    manager["retirement"].pending.stop();
  }
  {
    // The Manager ended before it could prove the exit.
    const computer = new Computer(), uid = computer.leave("builder", await computer.seed("builder"), false);
    computer.answer = "retired";
    const manager = computer.manager().loadPending().startPending(), said = logs.length;
    await pass(3_600);
    check("the next Manager keeps all three as well, and says once what is missing", computer.files().join() === [`builder.json`, `${uid}.retirement`].sort().join() && manager["retirement"].hasHold("builder")
      && computer.asked.length === 1 && logs.slice(said).filter((line) => line.includes("not proved to have ended")).length === 1 && !!manager["retirement"].held("builder")?.lastError?.includes("not proved"), logs.slice(said));
    manager["retirement"].pending.stop();
  }
  {
    // Two agents of one name whose exits nobody proved. The seat record is that of the second.
    const computer = new Computer(), [one, two] = [computer.leave("builder", undefined, false), computer.leave("builder", await computer.seed("builder"), false)];
    computer.answers.set(two, "retired");
    const manager = computer.manager().loadPending().startPending(), said = logs.length;
    await pass(5);
    const steps = logs.slice(said).filter((line) => line.includes("NEXT:"));
    check("the way out names the lifecycle a seat record must have to be deleted, and only for the confirmed one", steps.length === 1
      && steps[0]!.includes(`delete ${two}.retirement`) && steps[0]!.includes(`only if its instanceId is ${computer.instanceId} and its agent.identity.lifecycleUid is ${two}, and builder.runtime-ref only if its lifecycleUid is that one; leave them otherwise`) && !steps[0]!.includes(one), steps);
    check("and all three files stay", computer.files().join() === ["builder.json", `${one}.retirement`, `${two}.retirement`].sort().join(), computer.files());
    manager["retirement"].pending.stop();
  }
  for (const lingers of [false, true]) {
    // The disk refuses the first write, or the one that says that the process ended, while the service is away.
    const computer = new Computer(), manager = computer.manager().startPending();
    const { agent, uid, end } = await computer.run(manager, "builder", lingers), file = join(computer.records, `${uid}.retirement`);
    const refuse = () => { rmSync(file, { force: true }); mkdirSync(join(file, "taken"), { recursive: true }); };
    if (!lingers) refuse();
    computer.stop(manager, agent);
    if (lingers) { await pass(1); refuse(); end(); }
    await pass(1);
    const left = readSeatRecord(computer.root, space, "builder")?.agent.identity.lifecycleUid === uid && manager["retirement"].hasHold("builder"), said = logs.length;
    await pass(120);
    const silent = !logs.slice(said).some((line) => line.includes("could not be written down"));
    rmSync(file, { recursive: true });
    await pass(300);
    check(`a retirement ${lingers ? "whose exit " : "that "}cannot be written down leaves the seat record, and is written as soon as the disk allows it`, left && silent
      && computer.files().join() === `${uid}.retirement` && computer.pending(uid)?.exited === true, { left, silent, files: computer.files(), pending: computer.pending(uid) });
    manager["retirement"].pending.stop();
    const next = computer.manager().loadPending(), held = next["retirement"].hasHold("builder");
    computer.answer = "retired";
    next.startPending();
    await pass(1);
    check(`${lingers ? "then" : "so that"} the next Manager holds the name and finishes it`, held && computer.files().length === 0 && !next["retirement"].hasHold("builder"), computer.files());
  }
  {
    // The same where the service has confirmed and only the process is left: the file is written, and nobody is asked again.
    const computer = new Computer(), manager = computer.manager().startPending(), { agent, uid } = await computer.run(manager, "builder", true), file = join(computer.records, `${uid}.retirement`);
    mkdirSync(join(file, "taken"), { recursive: true });
    computer.answer = "retired";
    computer.stop(manager, agent);
    await pass(5);
    const unwritten = manager["retirement"].pendingCount;
    rmSync(file, { recursive: true });
    await pass(300);
    check("a confirmed one is written later too, keeps the seat record until the exit is proved, and asks the service no more", computer.asked.length === 1 && manager["retirement"].hasHold("builder")
      && computer.files().join() === ["builder.json", `${uid}.retirement`].sort().join() && computer.pending(uid)?.exited === false, { asked: computer.asked, files: computer.files() });
    check("until it is written it keeps the Manager from stopping", unwritten === 1 && manager["retirement"].pendingCount === 0, { unwritten, now: manager["retirement"].pendingCount });
    manager["retirement"].pending.stop();
  }
  {
    // A released seat that was ended because the service refused it: its retirement is written down and nothing else holds it.
    const computer = new Computer(), manager = computer.manager().startPending(), uid = await computer.seed("builder"), file = join(computer.records, `${uid}.retirement`);
    mkdirSync(join(file, "taken"), { recursive: true });
    computer.answer = "refused";
    manager["retirement"].pending.record({ id: principalKey(owner, "builder").key, name: "builder", lifecycleUid: uid, userOwner: owner }, true);
    await pass(5);
    const unwritten = manager["retirement"].pendingCount, asked = computer.asked.length;
    rmSync(file, { recursive: true });
    await pass(hour / 1_000);
    check("so does one that the service answered without confirming it", asked > 0 && unwritten === 1 && manager["retirement"].pendingCount === 0 && computer.pending(uid)?.exited === true, { asked, unwritten, now: manager["retirement"].pendingCount, files: computer.files() });
    manager["retirement"].pending.stop();
  }
  {
    const computer = new Computer(), manager = computer.manager(), uid = await computer.seed("sleeper");
    const live = readSeatRecord(computer.root, space, "sleeper")!;
    const asleep = { ...live, version: "cotal-seat-record/v2", state: "asleep", sleep: { at: Date.now(), sessionId: "session", reopen: true } } as AsleepSeatRecord;
    writeAsleepSeatRecord(computer.root, asleep);
    await retireRecordedSeat(manager, manager["config"], manager["startState"], "sleeper", asleep);
    await pass(1);
    check("a sleeping agent that is ended leaves its retirement on disk too", computer.files().join() === `${uid}.retirement` && computer.asked.length === 1, computer.files());
    manager["retirement"].pending.stop();
  }
  for (const crashed of [false, true]) {
    // Its own record stays: the file could not be written, or the Manager ended between the two writes.
    const computer = new Computer(), uid = await computer.seed("sleeper");
    const live = readSeatRecord(computer.root, space, "sleeper")!;
    const asleep = { ...live, version: "cotal-seat-record/v2", state: "asleep", sleep: { at: Date.now(), sessionId: "session", reopen: true } } as AsleepSeatRecord;
    writeAsleepSeatRecord(computer.root, asleep);
    let manager = computer.manager().startPending(), recovered = false;
    if (crashed) {
      computer.leave("sleeper", uid);
      manager = computer.manager().loadPending().startPending();
      await manager["sleepComponent"].recoverBootSleepers();
      recovered = manager["sleepComponent"]["asleep"].has("sleeper");
    } else {
      mkdirSync(join(computer.records, `${uid}.retirement`, "taken"), { recursive: true });
      await retireRecordedSeat(manager, manager["config"], manager["startState"], "sleeper", asleep);
    }
    await pass(1);
    const left = readSeatRecord(computer.root, space, "sleeper")?.state;
    if (!crashed) rmSync(join(computer.records, `${uid}.retirement`), { recursive: true });
    computer.answer = "retired";
    await pass(60);
    check(crashed ? "a sleeping agent whose retirement is pending is not taken up again, and its record goes with the retirement" : "the record of a sleeping agent goes with its retirement, also when that could not be written down",
      left === "asleep" && !recovered && readSeatRecord(computer.root, space, "sleeper") === undefined && !manager["retirement"].hasHold("sleeper"), { left, recovered, files: computer.files() });
    manager["retirement"].pending.stop();
  }
  {
    // The program of an agent ended with its Manager, and nothing can start that agent again. The next Manager reads its record.
    const computer = new Computer(), uid = await computer.seed("builder"), live = readSeatRecord(computer.root, space, "builder")!;
    writeSeatRecord(computer.root, { version: "cotal-seat-record/v1", instanceId: computer.instanceId, crashes: [], ...launchEvidence({ pid: undefined }),
      launchProcess: { pid: process.pid, start: "1" }, agent: live.agent });
    const manager = computer.manager().loadPending().startPending();
    await manager["sleepComponent"].recoverBootSleepers();
    await pass(1);
    check("an agent that ended with its Manager and can't be kept is retired: the service is asked, and the name waits for it", computer.asked.length > 0 && computer.asked.every((one) => one.uid === uid)
      && computer.files().join() === `${uid}.retirement` && computer.pending(uid)?.exited === true && manager["retirement"].hasHold("builder"), { asked: computer.asked, files: computer.files(), logs: logs.slice(-3) });
    computer.answer = "retired";
    await pass(60);
    check("then the name is free", computer.files().length === 0 && !manager["retirement"].hasHold("builder"), computer.files());
    manager["retirement"].pending.stop();
  }
  for (const [cause, forGood] of [["stopped-requested", true], ["preservation", false]] as const) {
    // A Manager ended after it noted a stop and before it wrote the retirement down. The next one finds the note and the record.
    const computer = new Computer(), uid = await computer.seed("builder"), live = readSeatRecord(computer.root, space, "builder")!;
    writeSeatRecord(computer.root, { version: "cotal-seat-record/v1", instanceId: computer.instanceId, crashes: [], ...launchEvidence({ pid: undefined }),
      launchProcess: { pid: process.pid, start: "1" }, agent: live.agent });
    const ending = beginSeatEnding(computer.root, space, computer.instanceId, uid, false);
    bindSeatEnding(ending, computer.root, space, "builder", uid);
    const noted = requestStop(ending, cause).confirmed;
    computer.answer = "retired";
    const manager = computer.manager().loadPending().startPending();
    await manager["sleepComponent"].recoverBootSleepers();
    await pass(60);
    check(forGood ? "an agent whose stop for good was only noted when its Manager ended is retired by the next one, and the name is free"
      : "control: the noted stop before an update asks for no retirement",
      noted && computer.asked.some((one) => one.uid === uid) === forGood && computer.files().length === 0 && !manager["retirement"].hasHold("builder"),
      { noted, asked: computer.asked, files: computer.files(), logs: logs.slice(-3) });
    manager["retirement"].pending.stop();
  }
  {
    // A signal ends the Manager. An agent that can be started again waits for the next one.
    const computer = new Computer(), manager = computer.manager(), [kept, other] = [await computer.run(manager, "kept"), await computer.run(manager, "other")];
    for (const { agent } of [kept, other]) Object.assign(agent.handle, { kind: "pty" });
    kept.agent.keepAfterHostRestart = true;
    await manager["stopForUnaskedExit"]("signal", [kept.agent, other.agent]);
    check("a Manager that a signal ends leaves the retirement of an agent that can't be started again, and the record of one that can",
      computer.files().join() === ["kept.json", `${other.uid}.retirement`].sort().join() && computer.pending(other.uid)?.exited === true, computer.files());
  }
  {
    // A killed Manager leaves only what is on disk. This agent's program ends with it, and nothing can start the agent again.
    const computer = new Computer(), manager = computer.manager(), { agent, uid } = await computer.run(manager, "builder"), [actorToken, sentinelCreds] = computer.secrets("builder", uid);
    Object.assign(agent, { launch: readSeatRecord(computer.root, space, "builder")!.agent.launch, secretPaths: { actorToken, sentinelCreds, health: `${actorToken}.health` } });
    Object.assign(agent.handle, { kind: "pty", pid: process.pid });
    const recorded = (delegated?: true) => {
      rmSync(computer.records, { recursive: true, force: true });
      agent.delegated = delegated;
      manager["refreshSeatRecord"](agent);
      return readSeatRecord(computer.root, space, "builder");
    };
    check("control: a Manager of the background service writes no such record", recorded() === undefined, computer.files());
    Object.assign(manager["config"], { remoteAuthority: undefined });
    check("control: an agent that only its user's intent retires gets no record", recorded(true) === undefined, computer.files());
    const record = recorded();
    check("an agent that can't be started again has a record too, with its program", record?.agent.identity.lifecycleUid === uid && record.launchProcess?.pid === process.pid, { record, logs: logs.slice(-2) });
    const next = computer.manager().loadPending().startPending();
    await next["sleepComponent"].recoverBootSleepers();
    await pass(1);
    check("while that program runs, the next Manager retires nothing and keeps the record", computer.asked.length === 0 && computer.files().join() === "builder.json", { asked: computer.asked, files: computer.files() });
    next["retirement"].pending.stop();
  }
  {
    const computer = new Computer(), first = computer.manager();
    const agents = [await computer.run(first, "one"), await computer.run(first, "two")];
    await preservationOf(first)!.teardownManagedAgents();
    check("a Manager that stops with its agents leaves their retirements on disk", computer.files().join() === agents.map(({ uid }) => `${uid}.retirement`).sort().join(), computer.files());
    computer.answer = "retired";
    const second = computer.manager().loadPending().startPending();
    await pass(1);
    check("the next Manager finishes them", computer.asked.length === 4 && computer.files().length === 0 && !second["retirement"].hasHold("one") && !second["retirement"].hasHold("two"), computer.files());
  }
  for (const [title, newerOwner] of [["a newer agent of the same name", owner], ["another account's agent with the same name", `u_${"b".repeat(26)}`]] as const) {
    const computer = new Computer(), uid = computer.leave("builder"), newer = await computer.seed("builder", undefined, newerOwner);
    computer.release("builder", newer);
    const manager = computer.manager().loadPending(), held = manager["retirement"].hasHold("builder");
    manager.startPending();
    await pass(5);
    computer.answer = "unconfirmed";
    await pass(30);
    check(`${title} is not held and keeps its record and secrets`, !held && !manager["retirement"].hasHold("builder") && readSeatRecord(computer.root, space, "builder")?.agent.identity.lifecycleUid === newer
      && computer.secrets("builder", newer).every((path) => existsSync(path)) && computer.asked.every((asked) => asked.uid === uid));
    check("its presence and an answer without a confirmation do not end the earlier retirement", computer.pending(uid) !== undefined && computer.asked.length > 1, computer.files());
    // The newer agent is stopped, and the service confirms that one.
    computer.answers.set(newer, "retired");
    manager["trackStoppedForTest"](newer, newerOwner);
    await pass(5);
    check(`nor does the service's confirmation for ${title}`, computer.secrets("builder", newer).every((path) => !existsSync(path)) && computer.pending(newer) === undefined
      && computer.pending(uid) !== undefined && manager["retirement"].held("builder")?.target.lifecycleUid === uid, computer.files());
    manager["retirement"].pending.stop();
  }
  {
    const computer = new Computer(), uid = await computer.seed("builder");
    const live = readSeatRecord(computer.root, space, "builder")!;
    writeEndedSeatRecord(computer.root, computer.instanceId, live.agent);
    computer.release("builder", uid);
    computer.leave("builder", uid);
    const manager = computer.manager().loadPending(), retirement = manager["retirement"];
    const loaded = retirement.pending.has(uid);
    computer.answer = "retired";
    manager.startPending();
    await pass(1);
    let launchHeld = false;
    try { checkSeatRecordLaunch(computer.root, space, "builder"); }
    catch (error) { launchHeld = error instanceof HeldSeatRecordError; }
    check("a legacy retirement journal settles without discarding unknown ended custody", loaded &&
      computer.asked.some(({ uid: asked }) => asked === uid) && computer.pending(uid) === undefined && launchHeld &&
      readSeatRecord(computer.root, space, "builder")?.state === "ended" &&
      readReleasedSeatReference(computer.root, space, "builder")?.lifecycleUid === uid, computer.files());
    retirement.pending.stop();
  }
  {
    const computer = new Computer(), uid = await computer.seed("builder");
    const path = join(computer.records, "builder.json");
    writeFileSync(path, JSON.stringify({ version: "cotal-seat-record/v2", state: "ended" }), { mode: 0o600 });
    computer.leave("builder", uid);
    computer.answer = "retired";
    const manager = computer.manager().loadPending().startPending(), retirement = manager["retirement"];
    await pass(1);
    check("a confirmed retirement settles even when its seat record cannot be parsed", computer.asked.length === 1 &&
      computer.asked[0]?.uid === uid && computer.pending(uid) === undefined && !retirement.hasHold("builder") && existsSync(path), computer.files());
    retirement.pending.stop();
  }
  {
    // Beside the pending retirement lies something of another agent with the name.
    const sleeps = { state: "asleep", sleep: { at: Date.now(), sessionId: "session", reopen: true } };
    const cases: [title: string, frees: boolean, record: object | "{", reference?: "its own" | "another" | "{"][] = [
      ["an agent that sleeps", true, sleeps], ["a released seat", true, {}, "its own"],
      ["the record of an agent that ended", false, { state: "ended" }], ["a damaged seat record", false, "{", "its own"],
      ["the start record of an agent that was not released", false, {}], ["a released seat with a damaged reference", false, {}, "{"],
      ["a seat record beside the reference of another agent", false, {}, "another"], ["a released seat with an agent ID that nothing here can check", false, { state: "live", agentUid: `ag_${"b".repeat(26)}` }, "its own"]];
    for (const [title, frees, change, reference] of cases) {
      const computer = new Computer(), other = await computer.seed("builder"), uid = computer.leave("builder"), path = join(computer.records, "builder.json");
      const live = JSON.parse(readFileSync(path, "utf8")) as object;
      if (change === "{") writeFileSync(path, change, { mode: 0o600 });
      else if ("state" in change) writeFileSync(path, JSON.stringify({ ...live, version: "cotal-seat-record/v2", ...change }), { mode: 0o600 });
      if (reference === "{") writeFileSync(join(computer.records, "builder.runtime-ref"), reference, { mode: 0o600 });
      else if (reference) computer.release("builder", reference === "another" ? mintLifecycleUid() : other);
      const staged = change === "{" || readSeatRecord(computer.root, space, "builder")?.agent.identity.lifecycleUid === other;
      const retirement = computer.manager().loadPending()["retirement"], now = { held: retirement.hasHold("builder"), count: retirement.pendingCount };
      check(`${title} ${frees ? "frees" : "does not free"} the name of an earlier one whose retirement is pending`, staged && now.held === !frees && now.count === 1, { staged, uid, ...now });
    }
  }
  for (const pending of [false, true]) {
    // The run of an agent that a stop did not release: its Manager ended with it.
    const computer = new Computer(), uid = await computer.seed("builder"), recovered: string[] = [];
    if (pending) computer.leave("builder", uid, false);
    const manager = computer.manager().loadPending(), sleep = manager["sleepComponent"];
    const recovery = mock.method(sleep, "recoverStoppedLaunch", async (record: SeatRecord) => { recovered.push(record.agent.identity.lifecycleUid); return true; });
    await sleep.recoverBootSleepers();
    recovery.mock.restore();
    check(pending ? "an interrupted run whose retirement is pending is not kept for another start" : "an interrupted run is looked at for another start", recovered.join() === (pending ? "" : uid), recovered);
    manager["retirement"].pending.stop();
  }
  {
    // Each seat record is readable and has one thing for which this Manager would not take the agent back.
    const computer = new Computer(), path = join(computer.records, "builder.json"), held: string[] = [];
    computer.release("builder", await computer.seed("builder"));
    computer.leave("builder");
    type Stored = { instanceId: string; agent: { space: string; name: string; identity: Record<string, unknown> } };
    const text = readFileSync(path, "utf8"), holds = () => computer.manager().loadPending()["retirement"].hasHold("builder"), free = !holds();
    const credential = (JSON.parse(text) as Stored).agent.identity.sentinelCredential;
    const changes: [string, (record: Stored) => void][] = [["another Manager", (record) => { record.instanceId = mintLifecycleUid(); }], ["another space", (record) => { record.agent.space = "another"; }],
      ["another name", (record) => { record.agent.name = "reader"; }], ["no signed-in agent", (record) => { record.agent.identity = { mode: "static", id: newIdentity().id, lifecycleUid: mintLifecycleUid(), credential }; }]];
    for (const [title, change] of changes) {
      const record = JSON.parse(text) as Stored;
      change(record);
      writeFileSync(path, JSON.stringify(record), { mode: 0o600 });
      if (readSeatRecord(computer.root, space, "builder") && holds()) held.push(title);
    }
    writeFileSync(path, text);
    if (process.platform !== "win32") { chmodSync(path, 0o644); if (holds()) held.push("readable by others"); }
    check("only a seat record from which this Manager could take the agent back frees the name", free && held.length === changes.length + (process.platform === "win32" ? 0 : 1), { free, held });
  }
  {
    // Who may control the Manager while the retirement of an agent is pending.
    const computer = new Computer(), uid = computer.leave("builder"), manager = computer.manager().loadPending(), other = `u_${"b".repeat(26)}`;
    const refused = () => !!manager["lifecycleMembershipRefusal"](principalKey(owner, "builder").key)?.includes(`lifecycle ${uid} (name "builder") is retiring`);
    const running = (runningOwner: string, actor: string) => manager.listed().set("builder", { name: "builder", id: principalKey(runningOwner, actor).key, lifecycleUid: mintLifecycleUid(), userOwner: runningOwner } as ManagedAgent);
    const alone = refused();
    computer.release("builder", await computer.seed("builder", undefined, other));
    const released = refused();
    running(other, "builder");
    const another = refused();
    running(owner, "reader");
    const actor = refused();
    const byLifecycle = (lifecycleUid: string) => manager["lifecycleMembershipRefusal"](principalKey(owner, "builder").key, lifecycleUid);
    check("a question about one lifecycle hears only of that one: the retiring one, not a newer one that sleeps",
      !!byLifecycle(uid)?.includes(`lifecycle ${uid} `) && byLifecycle(mintLifecycleUid()) === undefined);
    check("the retiring lifecycle says nothing about another principal, whatever lifecycle is named with it",
      manager["lifecycleMembershipRefusal"](principalKey(owner, "reader").key, uid) === undefined
      && manager["lifecycleMembershipRefusal"](principalKey(other, "builder").key, uid) === undefined);
    running(owner, "builder");
    check("the agent that retires may not control the Manager, whoever else has its name", alone && released && another && actor, { alone, released, another, actor });
    check("a newer agent of the same principal that runs here may", manager["lifecycleMembershipRefusal"](principalKey(owner, "builder").key) === undefined);
  }
  for (const answer of ["refused", "unconfirmed"] as const) {
    const computer = new Computer(), uid = computer.leave("builder");
    computer.answer = answer;
    const manager = computer.manager().loadPending(), waits = manager["retirement"].pendingCount;
    manager.startPending();
    await pass(1 + hour / 1_000);
    check(`a name stays taken while the service does not confirm (${answer}), and is asked for with longer pauses`, manager["retirement"].hasHold("builder") && computer.pending(uid) !== undefined
      && computer.asked.map(({ at }, i, all) => i && (at - all[i - 1]!.at) / 1_000).join() === "0,300,900,1800", computer.asked);
    check("it does not keep the Manager from stopping once the service has answered", waits === 1 && manager["retirement"].pendingCount === 0, waits);
    manager["retirement"].pending.stop();
  }
  for (const [title, first] of [["the one written down first", 0], ["the one written down last", 1]] as const) {
    const computer = new Computer(), left = [computer.leave("builder"), computer.leave("builder")], [one, two] = [left[first]!, left[1 - first]!];
    computer.answers.set(one, "retired");
    const manager = computer.manager().loadPending().startPending();
    await pass(2);
    const held = manager["retirement"].held("builder")?.target.lifecycleUid, kept = computer.files().join() === `${two}.retirement`;
    computer.answers.set(two, "retired");
    await pass(10);
    check(`two agents of one name hold it until each has its own answer (${title} gets it first)`, held === two && kept && computer.files().length === 0 && !manager["retirement"].hasHold("builder"), { one, two, held });
    manager["retirement"].pending.stop();
  }
  {
    // Each file is a valid one with one thing wrong.
    const computer = new Computer(), uid = mintLifecycleUid(), other = mintLifecycleUid();
    const valid = { version: "cotal-pending-retirement/v1", space, instanceId: computer.instanceId, account: owner, name: "builder", owner, actor: "builder", lifecycleUid: uid, exited: true };
    const wrong: Record<string, unknown> = { space: "another", instanceId: other, account: `u_${"b".repeat(26)}`, version: "cotal-pending-retirement/v2", name: "../builder", lifecycleUid: other, path: "/etc", actor: "reader", owner: "local" };
    const left: string[] = [];
    mkdirSync(computer.records, { recursive: true, mode: 0o700 });
    const file = join(computer.records, `${uid}.retirement`);
    const cases: [string, () => void][] = [...Object.entries(wrong).map(([key, value]): [string, () => void] => [key, () => writeFileSync(file, JSON.stringify({ ...valid, [key]: value }), { mode: 0o600 })]),
      ["damaged", () => writeFileSync(file, "{", { mode: 0o600 })],
      ...(process.platform === "win32" ? [] : [["readable by others", () => { writeFileSync(file, JSON.stringify(valid)); chmodSync(file, 0o644); }] satisfies [string, () => void]])];
    for (const [title, write] of cases) {
      rmSync(file, { force: true });
      write();
      const text = readFileSync(file, "utf8"), said = logs.length;
      const manager = computer.manager().loadPending().startPending();
      await pass(1);
      if (computer.asked.length === 0 && !manager["retirement"].hasHold("builder") && readFileSync(file, "utf8") === text && logs.length === said + 1) left.push(title);
      manager["retirement"].pending.stop();
    }
    check("a file of another space, Manager or account, one that names two agents, a damaged one and one others can read are left alone and reported", left.length === cases.length, left);
  }
  {
    // An earlier Manager released this agent, and this one took it back. The agent ends while the service is away.
    const computer = new Computer(), first = computer.manager().startPending();
    const { agent, uid, end } = await computer.run(first, "builder", true);
    computer.release("builder", uid);
    end();
    first["onAgentExit"](agent);
    await pass(1);
    check("an agent that was taken back and ends by itself leaves its retirement only", computer.files().join() === `${uid}.retirement` && computer.pending(uid)?.exited === true, computer.files());
    first["retirement"].pending.stop();
    const second = computer.manager().loadPending(), held = second["retirement"].hasHold("builder");
    computer.answer = "retired";
    second.startPending();
    await pass(1);
    check("and the next Manager holds its name and finishes it", held && computer.files().length === 0 && !second["retirement"].hasHold("builder"), computer.files());
  }
  for (const exited of [undefined, true, false]) {
    // The seat an earlier Manager released, alone and with a retirement that is pending for the same agent.
    const computer = new Computer(), uid = await computer.seed("builder"), manager = computer.manager(), taken: string[] = [];
    computer.release("builder", uid);
    if (exited !== undefined) computer.leave("builder", uid, exited);
    computer.answer = "retired";
    const before = computer.files().join(), scans = mock.method(preservationOf(manager) as unknown as { adoptReleasedSeat(name: string): Promise<string> }, "adoptReleasedSeat", async (name: string) => { taken.push(name); return "done"; });
    manager.loadPending().startPending();
    await pass(5);
    const held = manager["retirement"].hasHold("builder"), files = computer.files();
    const [title, right] = exited === undefined ? ["a released seat alone is taken back and not retired", taken.join() === "builder" && computer.asked.length === 0 && !held && files.join() === before]
      : exited ? ["with a pending retirement it is retired and not taken back, and its records go", taken.length === 0 && computer.asked.length === 1 && !held && files.length === 0]
      : ["while its exit is not proved the records and the name stay, and it is not taken back either", taken.length === 0 && computer.asked.length === 1 && held && files.join() === before];
    check(title, right, { taken, asked: computer.asked, held, files });
    scans.mock.restore();
    manager["retirement"].pending.stop();
  }
  {
    // The retirement of an earlier agent and that of a newer one with its name, which this Manager stops.
    const computer = new Computer(), older = computer.leave("builder"), manager = computer.manager().loadPending();
    const { agent, uid } = await computer.run(manager, "builder", true);
    computer.stop(manager, agent);
    await pass(1);
    const both = manager["retirement"].pendingCount;
    computer.answers.set(uid, "retired");
    manager.startPending();
    await pass(5);
    check("two agents of one name count as two retirements, and as one when only the process of the newer is left", both === 2 && manager["retirement"].pendingCount === 1 && computer.pending(older) !== undefined, { both, now: manager["retirement"].pendingCount });
    manager["retirement"].pending.stop();
  }
  {
    // The service confirmed the retirement, and the process still runs when somebody starts an agent of that name.
    const computer = new Computer(), manager = computer.manager().startPending(), { retirement } = manager as unknown as { retirement: StartedManager["retirement"] };
    const { agent, uid, end } = await computer.run(manager, "builder", true), file = join(computer.records, `${uid}.retirement`);
    computer.answer = "retired";
    computer.stop(manager, agent);
    await pass(5);
    const missing = retirement.held("builder")!.lastError;
    computer.answer = "away";
    retirement.redrive(retirement.held("builder")!.target);
    await pass(5);
    check("a new start of the name asks the service no more, and its refusal still says what is missing", computer.asked.length === 1 && !!missing?.includes("the Manager sees that by itself") && retirement.held("builder")?.lastError === missing, retirement.held("builder")?.lastError);
    // Then the process ends, and the file cannot be removed at first.
    const said = logs.length;
    rmSync(file);
    mkdirSync(join(file, "taken"), { recursive: true });
    end();
    await pass(60);
    const completed = () => logs.slice(said).filter((line) => line.includes("retirement completed")).length;
    const stuck = { held: retirement.hasHold("builder"), files: computer.files().join() === `${uid}.retirement`, count: retirement.pendingCount, completed: completed(), why: retirement.held("builder")?.lastError };
    rmSync(file, { recursive: true });
    await pass(300);
    check("a retirement whose file cannot be removed at the exit is not over: it holds the name and keeps the Manager from stopping", stuck.held && stuck.files && stuck.count === 1 && stuck.completed === 0 && !!stuck.why?.includes("could not be removed"), stuck);
    check("it is over as soon as the file can be removed, without asking the service again", computer.files().length === 0 && !retirement.hasHold("builder") && retirement.pendingCount === 0 && completed() === 1 && computer.asked.length === 1, { files: computer.files(), asked: computer.asked, completed: completed() });
    retirement.pending.stop();
  }
  {
    // The same for one that an earlier Manager left.
    const computer = new Computer(), uid = computer.leave("builder"), manager = computer.manager().loadPending(), file = join(computer.records, `${uid}.retirement`);
    rmSync(file);
    mkdirSync(join(file, "taken"), { recursive: true });
    computer.answer = "retired";
    manager.startPending();
    await pass(5);
    const stuck = { held: manager["retirement"].hasHold("builder"), files: computer.files().length, count: manager["retirement"].pendingCount };
    computer.answer = "away";
    rmSync(file, { recursive: true });
    await pass(300);
    check("so it is for the next Manager", stuck.held && stuck.files === 1 && stuck.count === 1 && computer.asked.length === 1 && computer.files().length === 0 && !manager["retirement"].hasHold("builder") && manager["retirement"].pendingCount === 0, { stuck, asked: computer.asked, files: computer.files() });
    manager["retirement"].pending.stop();
  }
  {
    // A runtime that cannot prove an exit.
    const computer = new Computer(), manager = computer.manager().startPending(), { agent, uid } = await computer.run(manager, "builder", true);
    const { waitForExit: _wait, ...handle } = agent.handle;
    agent.handle = handle;
    computer.answer = "retired";
    computer.stop(manager, agent);
    await pass(5);
    const said = manager["retirement"].held("builder")?.lastError;
    check("where no exit can be proved, the refusal names the steps for a person", !!said?.includes(`delete ${uid}.retirement`) && !said.includes("by itself"), said);
    manager["retirement"].pending.stop();
  }
  {
    // The sign-in service of this space runs on this computer, and the grant cannot be removed at first.
    const uid = mintLifecycleUid();
    await grant("keeper", uid);
    const file = join(root, ".cotal", "seat-records", space, `${uid}.retirement`);
    retirement.requestRetirement = async (a) => retirement.confirmRetirement(a);
    const failing = mock.method(cotalAuthProvider, "revokeAgent", () => { throw new Error("the grants cannot be written"); });
    manager["retirement"].pending.record({ ...target(uid), id: principalKey(owner, "keeper").key, name: "keeper" }, true);
    manager.startPending();
    await pass(2);
    const kept = existsSync(file) && findManagedActor(dir, owner, "keeper")?.lifecycleUid === uid;
    failing.mock.restore();
    await pass(5);
    check("a confirmed retirement stays on disk until the agent's grant is removed", kept && !existsSync(file) && findManagedActor(dir, owner, "keeper") === undefined, { kept });
    manager["retirement"].pending.stop();

    // The next Manager finds the retirement of another agent, and still cannot remove its grant.
    const next = mintLifecycleUid(), nextFile = join(root, ".cotal", "seat-records", space, `${next}.retirement`);
    await grant("keeper", next);
    writeFileSync(nextFile, JSON.stringify({ version: "cotal-pending-retirement/v1", space, instanceId, account: "local", name: "keeper", owner, actor: "keeper", lifecycleUid: next, exited: true }), { mode: 0o600 });
    const later = new StartedManager({ space, servers: "nats://127.0.0.1:1", runtime: "pty", workspaceRoot: root }).signedIn(instanceId, auth), { pending } = later["retirement"];
    later["retirement"].deprovisionBroker = async () => ({}) as Awaited<ReturnType<typeof retirement.deprovisionBroker>>;
    later["retirement"].requestRetirement = async (a) => pending.answered(a);
    const stillFailing = mock.method(cotalAuthProvider, "revokeAgent", () => { throw new Error("the grants cannot be written"); }), said = logs.length;
    later.loadPending().startPending();
    await pass(1);
    const afterAnswer = later["retirement"].hasHold("keeper") && existsSync(nextFile);
    later["retirement"].requestRetirement = async (a) => later["retirement"].confirmRetirement(a);
    await pass(2_000);
    check("an answer does not free the name while the grant stands", afterAnswer && later["retirement"].hasHold("keeper") && existsSync(nextFile), logs.slice(said));
    check("a revoke that keeps failing is said once", ["revoke agent grant", "is not yet revoked"].every((text) => logs.slice(said).filter((line) => line.includes(text)).length === 1), logs.slice(said));
    stillFailing.mock.restore();
    await pass(hour / 1_000);
    check("and both go with the grant", !later["retirement"].hasHold("keeper") && !existsSync(nextFile) && findManagedActor(dir, owner, "keeper") === undefined);
    later["retirement"].pending.stop();
  }
  mock.timers.reset();
  quiet.mock.restore();
} finally {
  home.restore();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
}
finish();
