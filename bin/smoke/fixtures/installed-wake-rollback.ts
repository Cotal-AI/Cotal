import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { epfStreamName, goalResultSubject, readCheckpointSpec, readCheckpointStatusLeader, readGoalResult, readGoalSpec, type GoalRef } from "@cotal-ai/core";
import { processBirth } from "../../daemon/lifetime.js";
import { selectExecutionProgram } from "../../cotal.js";
import type { HostedAgent, HostedManager } from "../../daemon/protocol.js";
import { startMockProvider } from "../../../packages/workspace/smoke/live-conformance/mock-provider.js";
import type { InstalledServiceSpace } from "./installed-service-manager.js";
import { acceptedWakeGoal, awaitInstalledPause, awaitWakeFixture, installedWakeRun, installedWakeTool, scheduleInstalledWake } from "./installed-opencode-wake.js";
import { launchInstalledWakePair } from "./installed-wake-recovery.js";
import type { installedWakeSeatCleanup } from "./installed-wake-seat-cleanup.js";
import { assertUnconfirmedWakeCandidate, installWakeStartupFault, publishUnconfirmedWakeCandidate } from "./installed-wake-start-guard.js";
import { fixtureOpenCodeBinary, installedManagerEntry, writeWakeProviderConfig } from "./released-workflow-turn.js";
import { rollbackPhase } from "./wake-rollback-budget.js";
import { assertV2Resumed, readWakeJournal, snapshotWakeHistory } from "./wake-rollback-evidence.js";

type Options = {
  cell: "A" | "B" | "C"; measurement: string; forwardDelay?: string;
  home: string; workspace: string; root: string; space: string; cli: string; env: NodeJS.ProcessEnv & { COTAL_HOME: string };
  installed: string; previous: string; candidate: string; candidateReference: string; ownerPid: number; fixture: InstalledServiceSpace;
  fault: ReturnType<typeof installWakeStartupFault>;
  recordLaunch: ReturnType<typeof installedWakeSeatCleanup>["recordLaunch"];
  start: () => Promise<HostedManager>;
  manager: () => Promise<HostedManager | undefined>;
  waitDaemon: (version: string, ownerPid: number, sameOwner?: boolean) => Promise<number>;
  stopEmptyManager: (pid: number) => Promise<void>;
  killManager: (pid: number) => Promise<void>;
  killOwner: (pid: number) => Promise<void>;
  onlyManagerUnit: (pid: number) => Promise<void>;
  stockMoveRecorded: () => Promise<boolean>;
  inventory: (pid: number) => Promise<readonly HostedAgent[]>;
};

type Pair = Awaited<ReturnType<typeof launchInstalledWakePair>>;
type Run = ReturnType<typeof installedWakeRun>;
type JournalStep = { kind: string; name: string; occurrence?: number; state: string; status?: string; requestId?: string; external?: unknown };

const busyMarker = "rollback-hold-native-prompt";
const parkedMarker = "/turn:rollback-parked#0";
const acceptedMarker = "/turn:rollback-accepted#0";

export function rollbackCutNotReached(cell: Options["cell"]): string {
  const cut = { A: "parked", B: "accepted", C: "crash" }[cell];
  return `automatic rollback ${cell}: ${cut} cut not reached`;
}

const bytes = (entry: string) => {
  const pkg = dirname(dirname(entry));
  return ["dist/cotal-program.js", "node_modules/@cotal-ai/manager/dist/turn-relay.js", "node_modules/@cotal-ai/runtime/dist/run-driver.js"]
    .map(file => readFileSync(join(pkg, file)));
};

export async function proveInstalledWakeRollback(options: Options): Promise<void> {
  const { home, root, env, cli, candidate, installed, previous, ownerPid, fault, cell } = options;
  let releaseBusy!: () => void;
  const busy = new Promise<void>(resolve => { releaseBusy = resolve; });
  let provider: Awaited<ReturnType<typeof startMockProvider>> | undefined;
  let passed = false;
  let failure: unknown;
  try {
    const mock = provider = await startMockProvider(["rollback-control"], async request => {
      if (request.last.startsWith(busyMarker)) await busy;
      return undefined;
    });
    const { binary, model, oldPid, instance, released } = await rollbackPhase("released Manager setup", 45, async () => {
      const binary = await fixtureOpenCodeBinary(home);
      const model = writeWakeProviderConfig(root, mock.url);
      const old = await options.start();
      assert.ok(old.pid && old.instanceId && old.managerVersion === previous);
      const released = bytes(installedManagerEntry(old.pid, root));
      assert.deepEqual(released, bytes(join(installed, "dist/cotal.js")));
      return { binary, model, oldPid: old.pid, instance: old.instanceId, released };
    });
    const updateAt = performance.now();
    const generation = await rollbackPhase("initial update", 420, () => publishUnconfirmedWakeCandidate(cli, root, installed, env, candidate));
    if (cell === "A") console.log(`rollback A initial-update-ms=${Math.ceil(performance.now() - updateAt)}`);
    const { manager, pair, run, cut, v2 } = await rollbackPhase("candidate and cut", 180, async () => {
      await options.waitDaemon(candidate, ownerPid, true);
      const current = await options.manager();
      if (current?.pid === oldPid && current.managerVersion === previous) {
        assert.deepEqual(await readCustodyInventory(options, oldPid), [], "the baseline Manager must be empty before preparing the candidate");
        await options.stopEmptyManager(oldPid);
      }
      const manager = await waitForManager(options, candidate, oldPid, instance);
      const run = installedWakeRun(cli, root, env, options.space, instance);
      const pair = await launchInstalledWakePair(options, run, instance, model, binary);
      const v2 = cell === "A" ? await armV2Control(root, run) : undefined;
      const cut = cell === "A" ? await armParked(options, pair) : await armAccepted(options, pair, run, () =>
        mock.requests().some(request => request.last.startsWith(busyMarker)));
      return { manager, pair, run, cut, v2 };
    });
    const birth = processBirth(manager.pid);
    const cutAt = performance.now();
    assert.ok(birth, "the cut Manager must still be live");
    const candidateBytes = bytes(options.candidateReference);
    assert.deepEqual(bytes(selectExecutionProgram(installed).entry), candidateBytes);
    assert.deepEqual(bytes(installedManagerEntry(manager.pid, root)), candidateBytes);
    const managerLog = join(options.workspace, "manager.log");
    const logStart = readFileSync(managerLog, "utf8").length;
    const readLog = () => readFileSync(managerLog, "utf8").slice(logStart);
    const fallback = async () => {
      assertUnconfirmedWakeCandidate(installed, generation);
      fault.arm();
      await options.killOwner(ownerPid);
      const answeredAt = await options.waitDaemon(previous, ownerPid, false);
      assert.equal(processBirth(manager.pid), birth, "the cut Manager exited before the restored service answered");
      fault.assertFallback(installed, env.COTAL_HOME, generation);
      return answeredAt;
    };
    if (cell === "B") {
      assert.ok(cut.goal, "B requires an accepted goal");
      await proveDrain(options, pair, run, cut, cut.goal, manager.pid, birth, instance, fallback, releaseBusy, released);
      console.log("PASS automatic rollback B: candidate stayed while the turn was open; one wake total");
    } else {
      const restored = await rollbackPhase("fallback and restored Manager", 180, async () => {
        const answeredAt = await fallback();
        if (cell === "C") {
          await options.onlyManagerUnit(manager.pid);
          assert.equal(processBirth(manager.pid), birth);
          assert.ok(cut.goal && Date.now() < cut.deadlineAt);
          assert.deepEqual(await cut.snapshot(), cut.before);
          assert.equal(pair.seat.claimId(cut.goal.ref.goalId), undefined);
          await options.killManager(manager.pid);
        }
        await awaitWakeFixture("the candidate Manager exited", () => processBirth(manager.pid) !== birth ? true : undefined, 180_000);
        const elapsed = Math.ceil(performance.now() - answeredAt);
        const restored = await waitForManager(options, previous, manager.pid, instance);
        assert.deepEqual(bytes(installedManagerEntry(restored.pid, root)), released);
        return { ...restored, elapsed };
      });
      await rollbackPhase("released fence", 120, async () => {
        if (cell === "A") await awaitWakeFixture("the released daemon records its stock Manager move", async () =>
          await options.stockMoveRecorded() ? true : undefined);
        await proveFence(options, pair, run, cut, restored.pid, instance, readLog, releaseBusy);
        if (v2) {
          await run.answer(v2.runId, "v2");
          const after = await awaitWakeFixture("the released Manager completes the original V2 run", async () => {
            const view = await run.show(v2.runId);
            return view.status?.state === "completed" ? view : undefined;
          });
          assertV2Resumed(v2.before, after);
        }
        if (cell === "A") {
          assert.ok(Date.now() < cut.deadlineAt, "the parked timer fell due during the released controls");
          assert.deepEqual(await cut.snapshot(), cut.before);
          if (options.forwardDelay === undefined) writeFileSync(`${options.measurement}.pending`, `${restored.elapsed}\n`, { flag: "wx", mode: 0o600 });
          console.log(`rollback A released-answer-to-candidate-exit-ms=${restored.elapsed}`);
          console.log(`rollback A cut-to-fence-ms=${Math.ceil(performance.now() - cutAt)}`);
          console.log(`rollback A parked-remaining-ms=${cut.deadlineAt - Date.now()}`);
        }
      });
      console.log(cell === "A" ? "PASS automatic rollback A: parked V3 fenced"
        : "PASS automatic rollback C: SIGKILL crash fenced; caller not taken back");
      passed = true;
      if (options.forwardDelay !== undefined) await proveParkedForward(options, pair, run, cut, restored.pid, instance, generation, candidateBytes);
    }
  } catch (error) {
    failure = error;
    if (!passed) console.error(rollbackCutNotReached(cell));
    else console.error("automatic rollback A forward: not reached");
    throw error;
  } finally {
    releaseBusy();
    try { await provider?.close(); }
    catch (error) {
      if (failure === undefined) throw error;
      console.error("automatic rollback: mock provider cleanup also failed");
    }
  }
}

type Goal = Awaited<ReturnType<typeof acceptedWakeGoal>>;
type Cut = { runId: string; marker: string; deadlineAt: number; goal?: Goal; timerToken?: string;
  snapshot: () => ReturnType<typeof snapshotWakeHistory>; before: Awaited<ReturnType<typeof snapshotWakeHistory>> };

async function armV2Control(root: string, run: Run) {
  const file = join(root, "v2-rollback-control.cotal.js");
  writeFileSync(file, 'await checkpoint("v2", "Continue on the restored Manager", { timeout: "9m" });\n', { flag: "wx" });
  const runId = await run.start(file);
  return { runId, before: await awaitInstalledPause(run, runId, "v2") };
}

async function armParked(options: Options, pair: Pair): Promise<Cut> {
  const { fixture } = options;
  const duration = options.forwardDelay ?? "7m";
  const runId = await scheduleInstalledWake(pair.seat, "schedule-parked", `const seat = await participant(); await sleep(${JSON.stringify(duration)}, { name: "rollback-timer" }); await turn(seat, { name: "rollback-parked", deadline: "6m" });`);
  const timer = await awaitWakeFixture("the recorded rollback sleep is waiting", async () => {
    const rows = await fixture.withRunJournal(runId, (planes, id) => readWakeJournal(planes, runId, id));
    const steps = rows.flatMap(({ record }) => record.kind === "step" ? [record.entry as JournalStep] : []);
    const sleep = steps.findLast(entry => entry.kind === "sleep" && entry.name === "rollback-timer");
    if (!sleep) return;
    assert.equal(sleep.state, "pending");
    assert.ok(sleep.requestId);
    assert.ok(steps.some(entry => entry.kind === "participant" && entry.state === "settled" && entry.status === "ok"));
    const ref = { endpoint: "manager", token: sleep.requestId };
    return await fixture.withGoals(async ctx => {
      const spec = await readCheckpointSpec(ctx.kv, ref);
      const status = await readCheckpointStatusLeader(ctx.jsm, ctx.space, ref);
      if (!spec || !status) return;
      assert.equal(status.value.state, "waiting");
      assert.equal(status.value.deadline, spec.initialDeadline);
      assert.ok(Date.now() < spec.initialDeadline);
      return { deadlineAt: spec.initialDeadline, timerToken: ref.token };
    });
  });
  await awaitWakeFixture("the parked run's OpenCode tool turn ended", () => pair.seat.finished("schedule-parked"));
  const snapshot = () => fixture.withRunJournal(runId, (planes, id) => snapshotWakeHistory(planes, id, runId));
  return { runId, marker: parkedMarker, ...timer, snapshot, before: await snapshot() };
}

async function armAccepted(options: Options, pair: Pair, run: Run, sawBusy: () => boolean): Promise<Cut> {
  const { fixture } = options;
  const runId = await scheduleInstalledWake(pair.seat, "schedule-accepted", 'const seat = await participant(); await checkpoint("relay", "Accept the goal", { timeout: "3m" }); await turn(seat, { name: "rollback-accepted", deadline: "6m" });');
  await awaitInstalledPause(run, runId, "relay");
  await awaitWakeFixture("the accepted run's OpenCode tool turn ended", () => pair.seat.finished("schedule-accepted"));
  await pair.seat.prompt(busyMarker);
  await awaitWakeFixture("OpenCode busy before the accepted relay", () => sawBusy() ? true : undefined);
  await run.answer(runId, "relay");
  const goal = await acceptedWakeGoal(fixture, runId, pair.caller.lifecycleUid);
  await awaitWakeFixture("the original connector holds the pulled goal", pair.seat.holdingWorkflowTurn);
  assert.equal(pair.seat.claimId(goal.ref.goalId), undefined, "the busy seat submitted a native wake before rollback");
  assert.deepEqual(await nativeIds(pair, acceptedMarker), [[], []]);
  const snapshot = () => fixture.withGoals(ctx => fixture.withRunJournal(runId, (planes, id) => snapshotWakeHistory(planes, id, runId, { ctx, ref: goal.ref })));
  assert.ok(Date.now() < goal.deadlineAt, "the accepted cut deadline is not open");
  return { runId, marker: acceptedMarker, deadlineAt: goal.deadlineAt, goal, snapshot, before: await snapshot() };
}

async function waitForManager(options: Options, version: string, priorPid: number, instance: string) {
  return await awaitWakeFixture(`Manager ${version} answering for ${instance}`, async () => {
    const row = await options.manager();
    return row?.state === "answering" && row.pid && row.pid !== priorPid && row.managerVersion === version && row.instanceId === instance
      ? { ...row, pid: row.pid } : undefined;
  }, 180_000);
}

async function readCustodyInventory(options: Options, pid: number) {
  const rows = await options.inventory(pid);
  for (const row of rows) {
    assert.ok(typeof row.lifecycleUid === "string" && row.lifecycleUid.length > 0,
      `The Manager's custody inventory has no lifecycleUid for agent "${row.name}".`);
  }
  return rows;
}

async function waitForCustody(options: Options, pair: Pair, pid: number) {
  await awaitWakeFixture("the Manager holds both original running lifecycles", async () => {
    const rows = await readCustodyInventory(options, pid);
    return [pair.caller, pair.peer].every(seat => rows.some(row => row.name === seat.name && row.lifecycleUid === seat.lifecycleUid && row.state === "running")) ? true : undefined;
  });
}

async function nativeIds(pair: Pair, marker: string) {
  const ids = async (seat: Pair["seat"]) => (await seat.messages()).filter(row => row.type === "user" && row.text?.includes(marker)).map(row => row.id);
  return await Promise.all([ids(pair.seat), ids(pair.other)]);
}

async function selfPull(pair: Pair, instance: string, marker: string, goal?: Goal) {
  const reply = await installedWakeTool(pair.seat, marker, "cotal_invoke", { endpoint: "manager", instance, command: "turn-pending", self: true });
  assert.ok(reply.includes(instance) && reply.includes('"turns"'), "the retained caller could not refresh its turn offer");
  if (goal) assert.ok(!reply.includes(goal.ref.goalId), "the released Manager offered the original wake");
  await awaitWakeFixture("the caller's self-pull finished", () => pair.seat.finished(marker));
}

async function proveFence(options: Options, pair: Pair, run: Run, cut: Cut, pid: number, instance: string, readLog: () => string, releaseBusy: () => void) {
  assert.ok(Date.now() < cut.deadlineAt, "the original rollback window closed");
  await options.onlyManagerUnit(pid);
  if (options.cell === "A") await waitForCustody(options, pair, pid);
  else {
    const ref = join(options.workspace, ".cotal", "seat-records", options.space, `${pair.caller.name}.runtime-ref`);
    assert.ok(!existsSync(ref), "the crashed Manager left a caller custody release reference");
    releaseBusy();
    await awaitWakeFixture("the original busy prompt ended", () => pair.seat.finished(busyMarker));
    await selfPull(pair, instance, "rollback-crash-caller-service", cut.goal);
    assert.ok(!(await readCustodyInventory(options, pid)).some(row => row.lifecycleUid === pair.caller.lifecycleUid), "the original caller was taken back after SIGKILL");
  }
  await awaitWakeFixture("the released Manager logs boot L5023", () => readLog().split("\n").some(line => line.includes(cut.runId) && /\bL5023\b/.test(line)) ? true : undefined);
  const resume = await installedWakeTool(pair.seat, "rollback-resume", "cotal_run", { verb: "resume", runId: cut.runId, instance });
  assert.match(resume, /\bL5023\b/);
  await awaitWakeFixture("the refused native resume finished", () => pair.seat.finished("rollback-resume"));
  assert.equal((await run.show(cut.runId)).status?.state, "running");
  if (options.cell === "A") await proveReleasedControls(pair, instance);
  assert.deepEqual(await cut.snapshot(), cut.before);
  if (cut.timerToken) {
    const ref = { endpoint: "manager", token: cut.timerToken };
    const timer = await options.fixture.withGoals(ctx => readCheckpointStatusLeader(ctx.jsm, ctx.space, ref));
    assert.equal(timer?.value.state, "waiting");
    assert.equal(timer?.value.deadline, cut.deadlineAt);
  }
  assert.deepEqual(await nativeIds(pair, cut.marker), [[], []]);
  if (cut.goal) assert.equal(pair.seat.claimId(cut.goal.ref.goalId), undefined);
  assert.ok(Date.now() < cut.deadlineAt, "the released fence must be observed before the original deadline");
}

async function proveReleasedControls(pair: Pair, instance: string) {
  const peer = await installedWakeTool(pair.other, "rollback-peer-service", "cotal_invoke", { endpoint: "manager", instance, command: "turn-pending", self: true });
  assert.ok(peer.includes(instance) && peer.includes('"turns"'), "the unrelated seat did not receive a released Manager reply");
  await awaitWakeFixture("the unrelated seat's native turn finished", () => pair.other.finished("rollback-peer-service"));
}

async function proveDrain(options: Options, pair: Pair, run: Run, cut: Cut, goal: Goal, pid: number, birth: string, instance: string,
  fallback: () => Promise<number>, releaseBusy: () => void, released: Buffer[]) {
  const measured = Number(readFileSync(options.measurement, "utf8").trim());
  assert.ok(Number.isSafeInteger(measured) && measured > 0, "B requires A's successful move measurement");
  const heldMs = Math.max(90_000, measured + 10_000);
  const holdSeconds = Math.ceil(heldMs / 1000);
  assert.ok(180 - holdSeconds > 60, "B cannot fit the stock move's quiet period in the time left after A's measurement");
  let observedMs = 0;
  await rollbackPhase("fallback and retained observation", 90 + holdSeconds, async () => {
    const answeredAt = await rollbackPhase("fallback", 90, fallback);
    const end = answeredAt + heldMs;
    assert.ok(Date.now() + heldMs + 75_000 < cut.deadlineAt, "B's original deadline cannot cover the required observation and settlement");
    await awaitWakeFixture("the candidate stayed while the turn was open", async () => {
      await options.onlyManagerUnit(pid);
      assert.equal(processBirth(pid), birth);
      const manager = await options.manager();
      assert.ok(manager?.pid === pid && manager.managerVersion === options.candidate && manager.instanceId === instance);
      assert.equal(await options.fixture.withGoals(ctx => readGoalResult(ctx, goal.ref)), undefined);
      assert.equal(pair.seat.claimId(goal.ref.goalId), undefined);
      assert.deepEqual(await nativeIds(pair, cut.marker), [[], []]);
      return performance.now() >= end ? true : undefined;
    }, heldMs + 5000);
    assert.deepEqual(await cut.snapshot(), cut.before);
    observedMs = Math.floor(performance.now() - answeredAt);
  });
  const receipt = await rollbackPhase("candidate native delivery and yield", 75, async () => {
    releaseBusy();
    try {
      const result = await completedWake(options, pair, run, cut, goal, instance);
      assert.ok(cut.before.relay?.spec.value.acceptedEpoch !== undefined);
      assert.equal(result.terminal.committer?.epoch, cut.before.relay.spec.value.acceptedEpoch);
      assert.equal(processBirth(pid), birth, "the candidate must still serve when the accepted turn returns");
      return result;
    } catch (error) {
      console.error("automatic rollback B: armed-gate delivery finding");
      throw error;
    }
  });
  console.log(`rollback B stayed-open-ms=${observedMs}`);
  await rollbackPhase("stock move and no duplicate", 180 - holdSeconds, async () => {
    const old = await waitForManager(options, options.previous, pid, instance);
    assert.deepEqual(bytes(installedManagerEntry(old.pid, options.root)), released);
    await options.onlyManagerUnit(old.pid);
    await waitForCustody(options, pair, old.pid);
    await awaitWakeFixture("the released daemon records its stock Manager move", async () => await options.stockMoveRecorded() ? true : undefined);
    await selfPull(pair, instance, "rollback-B-released-pull", goal);
    assert.deepEqual(await nativeIds(pair, cut.marker), [[receipt.claim], []]);
    assert.deepEqual(await options.fixture.withGoals(ctx => readGoalResult(ctx, goal.ref)), receipt.terminal);
    await assertOneTerminal(options.fixture, goal.ref);
    assert.deepEqual(await runRows(options, cut), receipt.rows);
  });
}

function runRows(options: Options, cut: Cut) {
  return options.fixture.withRunJournal(cut.runId, (planes, id) => readWakeJournal(planes, cut.runId, id));
}

async function completedWake(options: Options, pair: Pair, run: Run, cut: Cut, goal: Goal, instance: string) {
  const { fixture } = options;
  const spec = await fixture.withGoals(ctx => readGoalSpec(ctx, goal.ref));
  assert.ok(spec);
  assert.equal(spec.value.target?.lifecycleUid, pair.caller.lifecycleUid);
  assert.equal(spec.value.target?.owner, fixture.owner);
  if (cut.before.relay) assert.deepEqual(spec, cut.before.relay.spec);
  const terminal = await awaitWakeFixture("the original wake terminal", () => fixture.withGoals(ctx => readGoalResult(ctx, goal.ref)), Math.max(1, goal.deadlineAt - Date.now()));
  assert.equal(terminal.state, "succeeded");
  assert.equal(terminal.fingerprint, spec.value.fingerprint);
  assert.equal(terminal.committer?.instanceId, instance);
  assert.ok(terminal.ts < goal.deadlineAt);
  assert.ok(terminal.ts >= spec.value.acceptedAt);
  await assertOneTerminal(fixture, goal.ref);
  const claim = pair.seat.claimId(goal.ref.goalId);
  assert.ok(claim, "the original wake has no native message claim");
  assert.deepEqual(await nativeIds(pair, cut.marker), [[claim], []]);
  await awaitWakeFixture("the original run completed", async () => {
    const status = (await run.show(cut.runId)).status;
    assert.notEqual(status?.state, "failed", "the original workflow failed after delivery");
    return status?.state === "completed" ? true : undefined;
  });
  const rows = await runRows(options, cut);
  assert.deepEqual(rows.slice(0, cut.before.journal.length).map(({ seq, sha256 }) => ({ seq, sha256 })), cut.before.journal);
  const turns = rows.flatMap(({ record }) => record.kind === "step" && (record.entry as JournalStep).kind === "turn" ? [record.entry as JournalStep] : []);
  assert.equal(turns.filter(entry => entry.state === "pending" && entry.external === undefined).length, 1);
  assert.deepEqual(turns.filter(entry => entry.state === "settled").map(entry => entry.status), ["ok"]);
  assert.ok(turns.every(entry => entry.name === (cut.marker === parkedMarker ? "rollback-parked" : "rollback-accepted") &&
    entry.occurrence === 0 && entry.requestId === goal.ref.goalId));
  return { claim, terminal, rows };
}

async function assertOneTerminal(fixture: InstalledServiceSpace, ref: GoalRef) {
  await fixture.withGoals(async ctx => {
    const stream = epfStreamName(ctx.space);
    const subject = goalResultSubject(ctx.space, ref);
    const firstQuery = { seq: 0, next_by_subj: subject };
    const first = await ctx.jsm.streams.getMessage(stream, firstQuery);
    const last = await ctx.jsm.streams.getMessage(stream, { last_by_subj: subject });
    assert.ok(first && last && first.subject === subject && last.subject === subject);
    assert.equal(first.seq, last.seq, "the goal has a second stored terminal fact");
  });
}

async function proveParkedForward(options: Options, pair: Pair, run: Run, cut: Cut, priorPid: number, instance: string, generation: string, candidateBytes: Buffer[]) {
  assert.ok(Date.now() < cut.deadlineAt, "the parked timer fell due while the released Manager served");
  const { cli, root, installed, env, candidate, fault } = options;
  fault.disarm();
  await rollbackPhase("forward update", 420, () => publishUnconfirmedWakeCandidate(cli, root, installed, env, candidate, generation));
  await options.waitDaemon(candidate, options.ownerPid);
  const forward = await waitForManager(options, candidate, priorPid, instance);
  assert.deepEqual(bytes(installedManagerEntry(forward.pid, root)), candidateBytes);
  await options.onlyManagerUnit(forward.pid);
  await waitForCustody(options, pair, forward.pid);
  assert.ok(Date.now() < cut.deadlineAt, "the candidate did not recover custody before the original timer");
  await awaitWakeFixture("the candidate took back the parked run at boot", async () => {
    const rows = await runRows(options, cut);
    return rows.slice(cut.before.journal.length).some(({ record }) => record.kind === "activation") ? true : undefined;
  }, Math.max(1, cut.deadlineAt - Date.now()));
  assert.ok(Date.now() < cut.deadlineAt, "automatic activation was not observed before the timer");
  const goal = await acceptedWakeGoal(options.fixture, cut.runId, pair.caller.lifecycleUid, Math.max(1, cut.deadlineAt + 30_000 - Date.now()));
  const receipt = await completedWake(options, pair, run, cut, goal, instance);
  const acceptance = await options.fixture.withGoals(ctx => readGoalSpec(ctx, goal.ref));
  assert.ok(acceptance?.value.acceptedEpoch !== undefined);
  assert.equal(receipt.terminal.committer?.epoch, acceptance.value.acceptedEpoch);
  assert.ok(acceptance.value.acceptedAt >= cut.deadlineAt, "the parked turn was accepted before its original timer");
  const activation = receipt.rows[cut.before.journal.length]?.record;
  assert.ok(activation?.kind === "activation" && activation.replayedTo === cut.before.journal.at(-1)?.seq);
  const after = await options.fixture.withRunJournal(cut.runId, (planes, id) => snapshotWakeHistory(planes, id, cut.runId));
  assert.deepEqual(after.spec, cut.before.spec);
  assert.deepEqual(await nativeIds(pair, cut.marker), [[receipt.claim], []]);
  await assertOneTerminal(options.fixture, goal.ref);
  console.log("PASS automatic rollback A forward: boot continuation, one native wake and one terminal");
}
