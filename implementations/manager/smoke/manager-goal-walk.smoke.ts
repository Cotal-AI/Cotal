/**
 * What a Manager start spends on goals that other hosts of the space recorded.
 *
 * Before a host reports up it walks the goal index of its space. The index holds every goal any
 * host of the space has accepted and not yet cleared, so the walk grows with what the whole space
 * recorded, not with what this host left behind. Counts are the assertions, never elapsed time: a
 * request is one round trip, so a start that sends 2N of them for N foreign goals takes N times
 * longer on a slower link, and nothing here depends on the link. The elapsed time is printed only.
 * A subscription on `$JS.API.>` on a separate connection counts the requests that name a goal, as
 * `space-setup-existing` counts a repeated setup's.
 *
 * Part 1 starts a real host Manager beside a real sibling Manager on one broker. The index holds
 * N goals the sibling accepted, one of them already terminal, and 3 that the host's own dead
 * predecessor accepted (the same instance id, which a restart keeps).
 * - live sibling: the start sends no request for its goals and its terminal entry stays, since a
 *   live host clears its own. That is the graded defect, and it grows with N today.
 * - sibling stopped cleanly (its lease released): its goals are walked and none is settled, and its
 *   terminal entry is cleared by the walk.
 * Both ways the predecessor's goals end `uncertain` and leave the index, and no goal of the sibling
 * is settled or dropped. A control proves the tap sees per-goal requests, so "none" cannot pass by
 * the tap being blind.
 *
 * Part 2 drives the real GoalWriter against the same kind of index with the reader of the lease row
 * replaced by a function that answers live, absent or fails. No broker outage produced the failure:
 * the cell injects it, and says so. It proves that a failed read is neither skipped nor counted as
 * dead, that each other instance is asked once, and that this host's own id is never asked.
 *
 * Run: pnpm smoke:manager-goal-walk   (needs nats-server + node on PATH; boots its own broker)
 */
import { spawn as spawnProc } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jetstreamManager } from "@nats-io/jetstream";
import { Kvm } from "@nats-io/kv";
import { connect, type NatsConnection } from "@nats-io/transport-node";
import type { ActionContext, EpCaller, GoalRef } from "@cotal-ai/core";
import { SMOKE_BROKER_TOKEN, createSuite, freePort, makeSeatRoot, teardownOnSignal } from "@cotal-ai/smoke-kit";

for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
process.env.DO_NOT_TRACK = "1";
process.env.COTAL_TELEMETRY = "off";
const home = mkdtempSync(join(tmpdir(), "cotal-goalwalk-home-"));
process.env.COTAL_HOME = home;
Object.assign(process.env, {
  HOME: home, USERPROFILE: home,
  XDG_CONFIG_HOME: join(home, "xdg-config"), XDG_STATE_HOME: join(home, "xdg-state"), XDG_DATA_HOME: join(home, "xdg-data"), XDG_CACHE_HOME: join(home, "xdg-cache"),
});
const seatRoot = makeSeatRoot("goalwalk-seats-");
process.env.COTAL_SEAT_ROOT = seatRoot;
const {
  DEV_OWNER, actionContext, bindGoal, createGoal, digestIdToken, ensureAuthorityStores, isReachable, listGoalIndex, managerBucket,
  managerLeaseKey, mintLifecycleUid, newIdentity, readGoalResult, readGoalStatus, recordGoalIndex, recordsBucket, settleGoalUncertain,
  setupSpaceStreams,
} = await import("@cotal-ai/core");
const { createManagerInstanceIdentity, recordMesh } = await import("@cotal-ai/workspace");
const { Manager } = await import("../src/manager.js");
const { GoalWriter } = await import("../src/goal-writer.js");
const { MANAGER_ENDPOINT } = await import("../src/manager-service-contract.js");

const { check, finish, failed } = createSuite();
const dec = new TextDecoder();
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (read: () => Promise<boolean>, timeoutMs: number): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { if (await read()) return true; await wait(100); }
  return read();
};

const OWN_GOALS = 3;
const SIZES = [4, 20];
/** The broker of the part that is running: each part boots its own, so one part's end or failure cannot reach another's. */
let SERVER = "";
const caller: EpCaller = { owner: DEV_OWNER, actor: newIdentity().id, uid: mintLifecycleUid() };

type ManagerInstance = InstanceType<typeof Manager>;
const instanceIdOf = (m: ManagerInstance): string => (m as unknown as { managerInstanceId: string }).managerInstanceId;
const mkRoot = (): string => {
  const root = mkdtempSync(join(tmpdir(), "cotal-goalwalk-ws-"));
  mkdirSync(join(root, ".cotal", "agents"), { recursive: true });
  return root;
};

/** The reply prefix of this suite's own connections, so its seeding and polling reads are not counted as the start's. */
const PROBE_INBOX = "_INBOX_goalwalk_probe";
/** Names the step a setup error came from, so a red run says where, not only what. */
async function step<T>(name: string, fn: () => Promise<T>): Promise<T> {
  try { return await fn(); } catch (e) { throw new Error(`${name}: ${(e as Error).message}`); }
}

const dialProbe = (conns: NatsConnection[]) => async (): Promise<NatsConnection> => {
  const nc = await connect({ servers: SERVER, maxReconnectAttempts: 0, inboxPrefix: PROBE_INBOX });
  conns.push(nc);
  return nc;
};

/** One goal as the accepting host leaves it mid-flight: index entry, bind and an `accepted` record. */
async function seedGoal(ctx: ActionContext, goalId: string, iid: string, acceptedAt: number, readinessDeadlineMs: number): Promise<GoalRef> {
  const ref: GoalRef = { endpoint: MANAGER_ENDPOINT, caller, goalId };
  await recordGoalIndex(ctx, ref, iid);
  await bindGoal(ctx, ref, goalId);
  await createGoal(ctx, ref, {
    fingerprint: goalId, command: "spawn", caller: { id: `${caller.owner}.${caller.actor}`, lifecycleUid: caller.uid },
    acceptedEpoch: 0, requestId: goalId, sourceSeq: 0, acceptedAt, readinessDeadlineMs,
  });
  return ref;
}

/** A goal whose terminal committed and whose index entry its owner did not get to clear. */
async function seedTerminalGoal(ctx: ActionContext, goalId: string, iid: string): Promise<GoalRef> {
  const ref = await seedGoal(ctx, goalId, iid, Date.now() - 60_000, 1_000);
  await settleGoalUncertain(ctx, { ref, now: Date.now(), committer: { instanceId: iid, epoch: 0 } });
  return ref;
}

/** A turn entry: the index entry alone, which is all the walk reads before it hands the entry over. */
async function seedTurnEntry(ctx: ActionContext, goalId: string, iid: string): Promise<GoalRef> {
  const ref: GoalRef = { endpoint: MANAGER_ENDPOINT, caller, goalId };
  await recordGoalIndex(ctx, ref, iid, undefined, JSON.stringify({ payload: "fixture", holdEpoch: 0 }));
  return ref;
}

/** Counts, per named group, every JetStream API request whose subject or body names one of its goals, except this suite's own. */
function tapGoals(nc: NatsConnection, groups: Record<string, ReadonlySet<string>>) {
  const counts: Record<string, number> = Object.fromEntries(Object.keys(groups).map((name) => [name, 0]));
  const split: Record<string, number> = {};
  const sub = nc.subscribe("$JS.API.>", {
    callback: (_err, msg) => {
      if (msg.reply?.startsWith(PROBE_INBOX)) return;
      const text = `${msg.subject} ${dec.decode(msg.data)}`;
      const verb = msg.subject.split(".").slice(2, 4).join(".");
      for (const [name, ids] of Object.entries(groups)) {
        for (const id of ids) {
          if (!text.includes(id)) continue;
          counts[name]!++;
          split[`${name}:${verb}`] = (split[`${name}:${verb}`] ?? 0) + 1;
          return;
        }
      }
    },
  });
  return { counts, split, stop: () => sub.unsubscribe() };
}

const idsOf = (refs: GoalRef[]): Set<string> => new Set(refs.map((ref) => ref.goalId));

async function holdsLease(nc: NatsConnection, space: string, iid: string): Promise<boolean> {
  const entry = await (await new Kvm(nc).open(managerBucket(space))).get(managerLeaseKey(iid));
  return entry !== null && entry.operation === "PUT";
}

const indexOf = async (nc: NatsConnection, space: string) => listGoalIndex(await new Kvm(nc).open(recordsBucket(space)), MANAGER_ENDPOINT);

async function gradeSettled(tag: string, ctx: ActionContext, own: GoalRef[], foreign: GoalRef[], iidB: string, nc: NatsConnection, space: string): Promise<void> {
  const index = await indexOf(nc, space);
  const states = await Promise.all(own.map(async (ref) => (await readGoalResult(ctx, ref))?.state));
  check(`${tag} every goal the dead predecessor accepted ends uncertain`, states.every((s) => s === "uncertain"), states);
  check(`${tag} and leaves the index`, own.every((ref) => !index.some((e) => e.ref.goalId === ref.goalId)));
  const results = await Promise.all(foreign.map((ref) => readGoalResult(ctx, ref)));
  const statuses = await Promise.all(foreign.map(async (ref) => (await readGoalStatus(ctx, ref))?.value.state));
  check(`${tag} no goal the sibling accepted is settled`, results.every((r) => r === undefined) && statuses.every((s) => s === "accepted"), { results: results.length, statuses });
  check(`${tag} and none is dropped from the index`, foreign.every((ref) => index.some((e) => e.ref.goalId === ref.goalId && e.iid === iidB)));
}

interface Measure { foreign: number; beforeUp: number; own: number; split: Record<string, number>; upMs: number }

async function scenario(n: number, mode: "live" | "stopped"): Promise<Measure> {
  const tag = `[N=${n} ${mode}]`;
  const space = `goalwalk-${n}-${randomUUID().slice(0, 8)}`;
  const roots = [mkRoot(), mkRoot()];
  for (const root of roots) recordMesh({ space, server: SERVER, root, mode: "open", ts: new Date().toISOString() });
  const identityA = createManagerInstanceIdentity(roots[0]!, space, () => ({ instanceId: mintLifecycleUid(), serveIdentity: newIdentity() }));
  const conns: NatsConnection[] = [];
  const dial = dialProbe(conns);
  let sibling: ManagerInstance | undefined;
  let host: ManagerInstance | undefined;
  try {
    sibling = new Manager({ space, servers: SERVER, runtime: "pty", workspaceRoot: roots[1]! });
    await sibling.start();
    const iidB = instanceIdOf(sibling);
    const nc = await dial();
    await ensureAuthorityStores(await jetstreamManager(nc), new Kvm(nc), space);
    const ctx = await actionContext(nc, space);
    if (mode === "stopped") {
      await sibling.stop({ withAgents: true });
      sibling = undefined;
      check(`${tag} the sibling the goals name has released its lease when the start begins`, !(await holdsLease(nc, space, iidB)));
    } else check(`${tag} the sibling the goals name holds a live lease when the start begins`, await holdsLease(nc, space, iidB));
    const foreign: GoalRef[] = [];
    for (let i = 0; i < n; i++) foreign.push(await seedGoal(ctx, digestIdToken(`walk-foreign-${space}-${i}`), iidB, Date.now(), 600_000));
    const done = await seedTerminalGoal(ctx, digestIdToken(`walk-done-${space}`), iidB);
    const own: GoalRef[] = [];
    for (let i = 0; i < OWN_GOALS; i++) own.push(await seedGoal(ctx, digestIdToken(`walk-own-${space}-${i}`), identityA.instanceId, Date.now() - 60_000, 1_000));

    const tapNc = await dial();
    const tap = tapGoals(tapNc, { foreign: idsOf([...foreign, done]), own: idsOf(own) });
    await tapNc.flush();
    const t0 = performance.now();
    host = new Manager({ space, servers: SERVER, runtime: "pty", workspaceRoot: roots[0]! });
    await host.start();
    const upMs = Math.round(performance.now() - t0);
    const beforeUp = tap.counts.foreign!;
    // The predecessor's goals are given time to settle: a start may report up first and finish them after.
    const settled = await until(async () => (await Promise.all(own.map((ref) => readGoalResult(ctx, ref)))).every((r) => r !== undefined), 30_000);
    tap.stop();

    check(`${tag} the host that started is the instance the predecessor goals name`, instanceIdOf(host) === identityA.instanceId, { started: instanceIdOf(host), named: identityA.instanceId });
    check(`${tag} the predecessor's goals were settled within the wait`, settled);
    check(`${tag} the tap saw the requests the start made for its own predecessor's goals`, tap.counts.own! >= OWN_GOALS, tap.counts);
    await gradeSettled(tag, ctx, own, foreign, iidB, nc, space);
    const doneKept = (await indexOf(nc, space)).some((e) => e.ref.goalId === done.goalId);
    if (mode === "live") {
      check(`${tag} the sibling still holds its lease after the start`, await holdsLease(nc, space, iidB));
      check(`${tag} the start made no request for a goal whose accepting instance is live`, tap.counts.foreign === 0,
        { goalsOfLiveSibling: n + 1, requests: tap.counts.foreign, perGoal: tap.counts.foreign! / (n + 1), split: tap.split });
      check(`${tag} a live sibling's terminal goal keeps its index entry (a live host clears its own)`, doneKept);
    } else {
      check(`${tag} the sibling's goals were walked one by one (at least one request each)`, tap.counts.foreign! >= n + 1, { requests: tap.counts.foreign, split: tap.split });
      check(`${tag} the terminal goal of a sibling that is not live has its index entry cleared`, !doneKept);
    }
    return { foreign: tap.counts.foreign!, beforeUp, own: tap.counts.own!, split: tap.split, upMs };
  } finally {
    for (const nc of conns) await nc.drain().catch(() => nc.close());
    await host?.stop({ withAgents: true }).catch(() => {});
    await sibling?.stop({ withAgents: true }).catch(() => {});
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  }
}

/** The lease row a reader answers for a live instance. */
const leaseRow = (iid: string) => ({ info: { holder: "fixture", instanceId: iid, runtime: "pty", root: "/", pid: 1, since: Date.now() }, revision: 1, created: Date.now() });

/** The real GoalWriter, its reader of lease rows replaced. The failure below is injected: no broker outage produced it. */
async function injectedReader(): Promise<void> {
  const tag = "[injected reader]";
  const space = `goalwalk-inj-${randomUUID().slice(0, 8)}`;
  const conns: NatsConnection[] = [];
  const dial = dialProbe(conns);
  const logs: string[] = [];
  const realError = console.error;
  try {
    // No Manager runs in this part, so nothing has set the space up: a goal's bind and terminal are
    // published to the endpoint plane's streams, which a publish without a stream answers as "jetstream is not enabled".
    await step("setting the space up", () => setupSpaceStreams({ servers: SERVER, space }));
    const nc = await step("dialing the seeding connection", dial);
    await step("verifying the authority stores", async () => ensureAuthorityStores(await jetstreamManager(nc), new Kvm(nc), space));
    const ctx = await step("opening the seeding context", () => actionContext(nc, space));
    const own = mintLifecycleUid();
    const [liveIid, deadIid, unknownIid] = [mintLifecycleUid(), mintLifecycleUid(), mintLifecycleUid()];
    const groups: Record<string, { iid: string; spawn: GoalRef[]; done: GoalRef; turn: GoalRef }> = {};
    for (const [name, iid] of [["live", liveIid], ["dead", deadIid], ["unknown", unknownIid]] as const) {
      groups[name] = {
        iid,
        spawn: [
          await step(`seeding the ${name} instance's first goal`, () => seedGoal(ctx, digestIdToken(`inj-${name}-a-${space}`), iid, Date.now(), 600_000)),
          await step(`seeding the ${name} instance's second goal`, () => seedGoal(ctx, digestIdToken(`inj-${name}-b-${space}`), iid, Date.now(), 600_000)),
        ],
        done: await step(`seeding the ${name} instance's terminal goal`, () => seedTerminalGoal(ctx, digestIdToken(`inj-${name}-done-${space}`), iid)),
        turn: await step(`seeding the ${name} instance's turn entry`, () => seedTurnEntry(ctx, digestIdToken(`inj-${name}-turn-${space}`), iid)),
      };
    }
    const ownGoals = [
      await step("seeding this host's first goal", () => seedGoal(ctx, digestIdToken(`inj-own-a-${space}`), own, Date.now() - 60_000, 1_000)),
      await step("seeding this host's second goal", () => seedGoal(ctx, digestIdToken(`inj-own-b-${space}`), own, Date.now() - 60_000, 1_000)),
    ];
    const named = (name: string) => idsOf([...groups[name]!.spawn, groups[name]!.done, groups[name]!.turn]);

    const asked: string[] = [];
    const adopted: string[] = [];
    const reader = async (iid: string) => {
      asked.push(iid);
      if (iid === liveIid) return leaseRow(iid);
      if (iid === deadIid) return undefined;
      throw new Error("injected: the lease read failed");
    };
    const deps = {
      turnRelay: () => ({ hasAcceptance: () => false, markReconciled: () => {}, pendingSeats: () => [] }),
      adoptTurnGoal: async (entry: { iid: string }) => { adopted.push(entry.iid); },
      dial: (opts: Record<string, unknown>) => connect({ ...opts, servers: SERVER }),
      noticeSeatTurns: () => {},
      readInstanceLease: reader,
    } as unknown as ConstructorParameters<typeof GoalWriter>[1];
    const writer = new GoalWriter({ space, readinessTimeoutMs: 1_000 } as ConstructorParameters<typeof GoalWriter>[0], deps, { servePlane: {} } as ConstructorParameters<typeof GoalWriter>[2], { managerInstanceId: own } as ConstructorParameters<typeof GoalWriter>[3]);
    // The writer's own connection, with the default reply prefix, so the tap counts what the walk sends.
    const writerNc = await step("dialing the writer's connection", () => connect({ servers: SERVER, maxReconnectAttempts: 0 }));
    conns.push(writerNc);
    writer.goalWriter = { nc: writerNc, ctx: await step("opening the writer's context", () => actionContext(writerNc, space)), identity: newIdentity() };

    const tapNc = await dial();
    const tap = tapGoals(tapNc, { live: named("live"), dead: named("dead"), unknown: named("unknown"), own: idsOf(ownGoals) });
    await tapNc.flush();
    console.error = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
    await writer.reconcileGoalIndex();
    console.error = realError;
    const failures = logs.filter((line) => line.startsWith("! goal-index boot reconcile failed"));
    check(`${tag} the walk itself ran: it did not end in its own failure line`, failures.length === 0, failures);
    await tapNc.flush();
    tap.stop();

    check(`${tag} each other instance is asked once, and this host's own id never`, [...asked].sort().join() === [liveIid, deadIid, unknownIid].sort().join() && !asked.includes(own), asked);
    check(`${tag} a live instance's goals draw no request`, tap.counts.live === 0, { requests: tap.counts.live, split: tap.split });
    check(`${tag} an instance with no lease row is walked: a request for each of its goals`, tap.counts.dead! >= 4, { requests: tap.counts.dead, split: tap.split });
    check(`${tag} an instance whose lease read failed is walked the same way, never skipped`, tap.counts.unknown! >= 4, { requests: tap.counts.unknown, split: tap.split });
    check(`${tag} and never counted as dead: none of its goals is settled`,
      (await Promise.all([...groups.unknown!.spawn, ...groups.dead!.spawn, ...groups.live!.spawn].map((ref) => readGoalResult(ctx, ref)))).every((r) => r === undefined));
    const index = await indexOf(nc, space);
    const kept = (ref: GoalRef) => index.some((e) => e.ref.goalId === ref.goalId);
    check(`${tag} a terminal goal entry is cleared for an absent lease and for a failed read, and kept for a live one`,
      !kept(groups.dead!.done) && !kept(groups.unknown!.done) && kept(groups.live!.done), index.map((e) => e.iid));
    check(`${tag} turn entries follow the same rule: handed over unless the instance is live`, [...adopted].sort().join() === [deadIid, unknownIid].sort().join(), adopted);
    check(`${tag} this host's own goals are settled uncertain and leave the index`,
      (await Promise.all(ownGoals.map((ref) => readGoalResult(ctx, ref)))).every((r) => r?.state === "uncertain") && ownGoals.every((ref) => !kept(ref)));
    check(`${tag} one line names the instance whose lease could not be read, and no other`,
      logs.filter((line) => line.includes("lease") && line.includes(unknownIid)).length === 1 && !logs.some((line) => line.includes("lease") && (line.includes(liveIid) || line.includes(deadIid))), logs);
    check(`${tag} the gate on new acceptances opens once the walk is done`, writer.goalReconcileDone === true);
  } finally {
    console.error = realError;
    for (const nc of conns) await nc.drain().catch(() => nc.close());
  }
}

/** Runs one part on a broker of its own, and ends that broker whatever the part does. */
async function onOwnBroker<T>(fn: () => Promise<T>): Promise<T> {
  const port = await freePort();
  const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
  const broker = spawnProc("nats-server", ["-a", "127.0.0.1", "-p", String(port), "-js", "-sd", join(dir, "js")], { stdio: "ignore" });
  const release = teardownOnSignal(broker, dir);
  SERVER = `nats://127.0.0.1:${port}`;
  try {
    for (let i = 0; i < 100 && !(await isReachable(SERVER)); i++) await wait(100);
    if (!(await isReachable(SERVER))) throw new Error(`the broker never came up on ${port}`);
    return await fn();
  } finally {
    broker.kill("SIGKILL");
    await wait(300);
    rmSync(dir, { recursive: true, force: true });
    release();
  }
}

/** A part that cannot run is graded failed under its own name, and the other parts still run. */
async function part(name: string, fn: () => Promise<void>): Promise<void> {
  try { await fn(); }
  catch (error) { check(`${name} ran to its end (a failure here is a setup error and proves nothing about the walk)`, false, (error as Error).message); }
}

try {
  await part("the live-sibling part", async () => {
    const measured: Measure[] = [];
    for (const n of SIZES) {
      const m = await onOwnBroker(() => scenario(n, "live"));
      console.log(`  N=${n} live: ${m.foreign} requests for the sibling's goals (${m.beforeUp} of them before the start reported up), ${m.own} for the predecessor's, up after ${m.upMs} ms`, m.split);
      measured.push(m);
    }
    check(`the start's requests for live siblings' goals do not grow with how many there are (N=${SIZES[0]} against N=${SIZES[1]})`,
      measured.length === SIZES.length && measured[0]!.foreign === measured[1]!.foreign, measured.map((m) => m.foreign));
  });
  await part("the stopped-sibling part", async () => {
    const stopped = await onOwnBroker(() => scenario(SIZES[0]!, "stopped"));
    console.log(`  N=${SIZES[0]} stopped: ${stopped.foreign} requests for the sibling's goals, ${stopped.own} for the predecessor's, up after ${stopped.upMs} ms`, stopped.split);
  });
  await part("the injected-reader part", () => onOwnBroker(injectedReader));
} finally {
  rmSync(home, { recursive: true, force: true });
  rmSync(seatRoot, { recursive: true, force: true });
}

finish();
process.exit(failed() > 0 ? 1 : 0);
