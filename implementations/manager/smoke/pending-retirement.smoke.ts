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
import { readSeatRecord, writeAsleepSeatRecord, writeReleasedSeatReference, writeSeatRecord, type AsleepSeatRecord } from "../src/resume.js";
import { retireFencedSleepingSeat } from "../src/sleep-relaunch.js";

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
}

const secret = "pending-retirement-fixture", hour = 3_600_000;
/** `refused` turns down the first of the service's two steps. `replaced` accepts it, and then finds a newer agent. */
type Answer = "away" | "refused" | "replaced" | "retired";

/** A hosted space with one computer. Its Managers share a workspace, an instance ID and the service. */
class Computer {
  readonly root = workspace();
  readonly instanceId = mintLifecycleUid();
  readonly store = workspaceSecretStore(this.root);
  readonly records = join(this.root, ".cotal", "seat-records", space);
  answer: Answer = "away";
  /** The lifecycles the service was asked to retire, with the time. */
  readonly asked: { uid: string; at: number }[] = [];

  manager(account = owner, instanceId = this.instanceId): StartedManager {
    const remoteAuthority = { space, instanceId, owner: account, prepareAgentRetirement: async ({ target }: { target: { lifecycleUid: string } }) => {
      this.asked.push({ uid: target.lifecycleUid, at: Date.now() });
      if (this.answer === "away") throw Object.assign(new Error("the service is away"), { status: 503 });
      if (this.answer === "refused") throw Object.assign(new Error("the service refused"), { status: 409 });
    } } as unknown as NonNullable<ManagerOptions["remoteAuthority"]>;
    const manager = new StartedManager({ space, servers: "nats://127.0.0.1:1", runtime: "pty", workspaceRoot: this.root, remoteAuthority }).signedIn(instanceId);
    const retirement = manager["retirement"];
    retirement.driveRetirement = async (a) => this.answer === "replaced" ? retirement.pending.answered(a) : retirement.confirmRetirement(a);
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

  /** An agent `manager` runs. Its process ends when it is stopped, or with `lingers` only when `end` is called. */
  async run(manager: StartedManager, name: string, lingers = false): Promise<{ agent: ManagedAgent; uid: string; end: () => void }> {
    const uid = await this.seed(name);
    let running = true, end!: () => void;
    const ended = new Promise<void>((done) => { end = () => { running = false; done(); }; });
    const handle: AgentHandle = { name, kind: "tmux", status: () => running ? "running" : "exited", stop: () => { if (!lingers) end(); },
      waitForExit: () => ended, interrupt: () => {}, attach: () => { throw new Error("not attachable"); } };
    const agent = { name, agent: "pi", id: principalKey(owner, name).key, lifecycleUid: uid, userOwner: owner, spawner: "operator", startedAt: Date.now(), handle,
      launch: { source: { kind: "persona", ref: name }, allowSubscribe: [] } } as unknown as ManagedAgent;
    manager.listed().set(name, agent);
    return { agent, uid, end };
  }

  stop(manager: StartedManager, agent: ManagedAgent): void {
    manager["stopAndTrack"](agent, { kind: "stopped-shutdown" });
  }

  files(): string[] { return existsSync(this.records) ? readdirSync(this.records).sort() : []; }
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
  {
    const computer = new Computer(), manager = computer.manager().startPending();
    const { agent, uid } = await computer.run(manager, "builder");
    mkdirSync(join(computer.records, `${uid}.retirement`, "taken"), { recursive: true });
    computer.stop(manager, agent);
    await pass(1);
    check("a retirement that cannot be written down leaves the seat record", readSeatRecord(computer.root, space, "builder")?.agent.identity.lifecycleUid === uid && manager["retirement"].hasHold("builder"), computer.files());
    manager["retirement"].pending.stop();
  }
  {
    const computer = new Computer(), manager = computer.manager(), uid = await computer.seed("sleeper");
    const live = readSeatRecord(computer.root, space, "sleeper")!;
    const asleep = { ...live, version: "cotal-seat-record/v2", state: "asleep", sleep: { at: Date.now(), sessionId: "session", reopen: true } } as AsleepSeatRecord;
    writeAsleepSeatRecord(computer.root, asleep);
    await retireFencedSleepingSeat(manager, manager["config"], manager["startState"], "sleeper", asleep);
    await pass(1);
    check("a sleeping agent that is ended leaves its retirement on disk too", computer.files().join() === `${uid}.retirement` && computer.asked.length === 1, computer.files());
    manager["retirement"].pending.stop();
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
  for (const [title, newerOwner, ends] of [["an agent that replaced the earlier one", owner, true], ["another account's agent with the same name", `u_${"b".repeat(26)}`, false]] as const) {
    const computer = new Computer(), first = computer.manager();
    const { agent, uid } = await computer.run(first, "builder");
    computer.stop(first, agent);
    await pass(1);
    const newer = await computer.seed("builder", undefined, newerOwner);
    const second = computer.manager().loadPending();
    const held = second["retirement"].hasHold("builder");
    second.startPending();
    await pass(1);
    const whileAway = computer.pending(uid) !== undefined;
    computer.answer = "replaced";
    await pass(30);
    check(`${title} is not held and keeps its record and secrets`, !held && readSeatRecord(computer.root, space, "builder")?.agent.identity.lifecycleUid === newer
      && computer.secrets("builder", newer).every((path) => existsSync(path)) && computer.asked.every((asked) => asked.uid === uid));
    check(`${ends ? "the earlier retirement ends then, on the service's answer" : "it does not end the earlier retirement"}`, whileAway && (computer.pending(uid) === undefined) === ends);
    second["retirement"].pending.stop();
  }
  {
    const computer = new Computer(), first = computer.manager();
    const { agent, uid } = await computer.run(first, "builder");
    computer.stop(first, agent);
    await pass(1);
    computer.answer = "refused";
    const second = computer.manager().loadPending(), held = second["retirement"].hasHold("builder"), before = computer.asked.length;
    second.startPending();
    await pass(1);
    check("a refusal gives a name held since the start back to the service", held && !second["retirement"].hasHold("builder") && computer.pending(uid) !== undefined);
    await pass(hour / 1_000);
    check("and is asked again with longer pauses", computer.asked.slice(before).map(({ at }, i, all) => i && (at - all[i - 1]!.at) / 1_000).join() === "0,300,900,1800", computer.asked.slice(before));
    second["retirement"].pending.stop();
  }
  {
    // Each file is a valid one with one thing wrong.
    const computer = new Computer(), uid = mintLifecycleUid(), other = mintLifecycleUid();
    const valid = { version: "cotal-pending-retirement/v1", space, instanceId: computer.instanceId, account: owner, name: "builder", owner, actor: "builder", lifecycleUid: uid, exited: true };
    const wrong: Record<string, unknown> = { space: "another", instanceId: other, account: `u_${"b".repeat(26)}`, version: "cotal-pending-retirement/v2", name: "../builder", lifecycleUid: other, path: "/etc" };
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
    check("a file of another space, Manager or account, a damaged one and one others can read are left alone and reported", left.length === cases.length, left);
    rmSync(file, { force: true });
    writeFileSync(file, JSON.stringify(valid), { mode: 0o600 });
    writeReleasedSeatReference(computer.root, space, "builder", { version: "cotal-released-seat/v1", lifecycleUid: uid, kind: "tmux", id: "1" });
    const manager = computer.manager().loadPending().startPending();
    await pass(1);
    check("a seat that was released and not ended yet is not retired from its file", computer.asked.length === 0 && !manager["retirement"].hasHold("builder"));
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
  }
  mock.timers.reset();
  quiet.mock.restore();
} finally {
  home.restore();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
}
finish();
