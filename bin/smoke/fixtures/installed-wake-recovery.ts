import assert from "node:assert/strict";
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { readCheckpointSettle, readCheckpointSpec, readGoalResult, readGoalSpec } from "@cotal-ai/core";
import { processBirth } from "../../daemon/lifetime.js";
import { logTimePrefix } from "../../daemon/native-log.js";
import type { HostedAgent, HostedManager } from "../../daemon/protocol.js";
import { readReleasedSeatReference } from "../../../implementations/manager/src/resume.js";
import { goalKey, turnHoldToken, TURN_ANSWER_RETENTION_MS } from "../../../implementations/manager/src/turn-relay.js";
import { startMockProvider } from "../../../packages/workspace/smoke/live-conformance/mock-provider.js";
import type { InstalledServiceSpace } from "./installed-service-manager.js";
import { acceptedWakeGoal, awaitInstalledPause, awaitWakeFixture, installedWakeRun, installedWakeSeat, installedWakeTool, scheduleInstalledWake } from "./installed-opencode-wake.js";
import type { installedWakeSeatCleanup } from "./installed-wake-seat-cleanup.js";
import { fixtureOpenCodeBinary, writeWakeProviderConfig } from "./released-workflow-turn.js";
import { readWakeJournal } from "./wake-rollback-evidence.js";

type InstalledWakeOptions = {
  home: string; workspace: string; root: string; space: string; env: NodeJS.ProcessEnv; cli: string; version: string;
  fixture: InstalledServiceSpace;
  recordLaunch: ReturnType<typeof installedWakeSeatCleanup>["recordLaunch"];
  start: () => Promise<HostedManager>;
  manager: () => Promise<HostedManager | undefined>;
  inventory: (pid: number) => Promise<readonly HostedAgent[]>;
  signal: (pid: number, sig: "SIGTERM" | "SIGSTOP" | "SIGKILL" | "SIGCONT") => Promise<void>;
};

const orderlyTurn = "orderly-stop-before-yield";
const crashTurn = "sigkill-before-yield";
const turnMarker = (name: string) => `/turn:${name}#0`;
const ANSWER_NOT_SAVED = "the seat reported the turn's outcome before the deadline, but it was not saved; the work may have been done in part or in full";

export async function proveInstalledWakeRecovery(options: InstalledWakeOptions): Promise<void> {
  const { home, root } = options;
  let releaseOrderly!: () => void;
  let releaseCrash!: () => void;
  const orderly = new Promise<void>(resolve => { releaseOrderly = resolve; });
  const crash = new Promise<void>(resolve => { releaseCrash = resolve; });
  const orderlyMarker = turnMarker(orderlyTurn), crashMarker = turnMarker(crashTurn);
  const provider = await startMockProvider(["rollback-control"], async request => {
    if (request.last.includes(orderlyMarker)) await orderly;
    if (request.last.includes(crashMarker)) await crash;
    return undefined;
  });
  try {
    const binary = await fixtureOpenCodeBinary(home);
    const model = writeWakeProviderConfig(root, provider.url);
    const nativeRequests = (marker: string) => provider.requests().filter(request => request.last.includes(marker)).length;
    const first = await armNativeWake(options, await options.start(), model, binary, orderlyTurn, nativeRequests);
    const next = await proveOrderlyStop(options, first, releaseOrderly);
    assert.equal(nativeRequests(first.marker), 1);
    console.log("PASS orderly-stop-before-yield: one native message, one goal terminal, one settled turn, same-folder peer zero");

    // A seat from the first cell can have a release pointer left by the orderly stop.
    const second = await armNativeWake(options, next, model, binary, crashTurn, nativeRequests, ["crash_caller", "crash_peer"]);
    await proveSigkill(options, second, releaseCrash);
    assert.equal(nativeRequests(second.marker), 1);
    console.log("PASS sigkill-before-yield: known gap: caller not taken back, no second native message or run step, goal unsettled until its original deadline");
  } finally { releaseOrderly(); releaseCrash(); await provider.close(); }
}

export async function launchInstalledWakePair({ root, workspace, space, recordLaunch }: Pick<InstalledWakeOptions, "root" | "workspace" | "space" | "recordLaunch">,
  run: ReturnType<typeof installedWakeRun>, instance: string, model: string, binary: string, names: readonly [string, string] = ["wake_caller", "wake_peer"]) {
  const personas = join(workspace, ".cotal", "agents");
  mkdirSync(personas, { recursive: true });
  for (const name of names) {
    writeFileSync(join(personas, `${name}.md`), `---\nname: ${name}\nagent: opencode\nmodel: ${model}\ncapabilities: [run]\nsubscribe: []\nallowSubscribe: []\nallowPublish: []\n---\nRun only the disposable loopback test instructions.\n`, { flag: "wx" });
    await recordLaunch(name, instance);
    const { result } = JSON.parse((await run.command("spawn", name, "--cwd", root, "--detach", "--no-events")).stdout) as {
      result: { name?: string; managerInstanceId?: string; lifecycleUid?: string };
    };
    assert.ok(result.name === name && result.managerInstanceId === instance, "spawn did not identify the fixture seat and its Manager");
    if (result.lifecycleUid) await recordLaunch(name, instance, result.lifecycleUid);
  }
  const { items } = JSON.parse((await run.command("ps")).stdout).result as { items: { name: string; cwd: string; lifecycleUid: string }[] };
  const [caller, peer] = names.map(name => items.find(row => row.name === name));
  assert.ok(caller?.lifecycleUid && peer?.lifecycleUid && caller.cwd === peer.cwd && caller.cwd === root);
  assert.notEqual(caller.lifecycleUid, peer.lifecycleUid);
  for (const agent of [caller, peer]) await recordLaunch(agent.name, instance, agent.lifecycleUid);
  const seat = await installedWakeSeat(workspace, space, instance, caller.name, caller.lifecycleUid, binary);
  const other = await installedWakeSeat(workspace, space, instance, peer.name, peer.lifecycleUid, binary);
  for (const native of [seat, other]) assert.equal(realpathSync(`/proc/${native.pid}/cwd`), root);
  return { caller, peer, seat, other };
}

async function armNativeWake(options: InstalledWakeOptions, hosted: HostedManager, model: string, binary: string,
  name: string, nativeRequests: (marker: string) => number, names?: readonly [string, string]) {
  const { cli, env, root, space, fixture } = options;
  const { pid, instanceId: instance } = hosted;
  assert.ok(pid && instance && hosted.managerVersion === options.version);
  const run = installedWakeRun(cli, root, env, space, instance);
  const pair = await launchInstalledWakePair(options, run, instance, model, binary, names);
  const { caller, seat } = pair;
  const runId = await scheduleInstalledWake(seat, `${name}-setup`, `
    const seat = await participant();
    await checkpoint("ready", "Start the sleep", { timeout: "3m" });
    await sleep("2s", { name: "scheduled" });
    await turn(seat, { name: ${JSON.stringify(name)}, deadline: "3m" });
  `);
  const before = await awaitInstalledPause(run, runId, "ready");
  assert.equal(before.spec.pins.languageVersion, "3");
  assert.ok(before.journal.some(row => row.kind === "step" && row.effect === "participant" && row.agents?.includes(`${caller.name}#${caller.lifecycleUid}`)));
  await run.answer(runId, "ready");
  const goal = await acceptedWakeGoal(fixture, runId, caller.lifecycleUid);
  const marker = turnMarker(name);
  await awaitWakeFixture("OpenCode accepted the wake with the provider response held", () => nativeRequests(marker) > 0 ? true : undefined);
  const claim = seat.claimId(goal.ref.goalId);
  assert.ok(claim, "the connector recorded no native dispatch claim");
  await assertOneNativeMessage(pair, marker, claim);
  const terminal = () => fixture.withGoals(ctx => readGoalResult(ctx, goal.ref));
  assert.equal(await terminal(), undefined, "the wake must still be open before the cut");
  const acceptance = await fixture.withGoals(ctx => readGoalSpec(ctx, goal.ref));
  assert.ok(acceptance);
  const cgroup = (id: number) => /^0::(.+)$/m.exec(readFileSync(`/proc/${id}/cgroup`, "utf8"))?.[1];
  const seatCgroup = cgroup(seat.pid), managerCgroup = cgroup(pid);
  assert.ok(seatCgroup && managerCgroup && seatCgroup !== managerCgroup && !seatCgroup.startsWith(`${managerCgroup}/`),
    "the native seat needs independent systemd custody to survive this Manager cut");
  const birth = processBirth(pid);
  assert.ok(birth, "the Manager process must be live at the cut");
  const exit = () => awaitWakeFixture("the original Manager exited", () => processBirth(pid) !== birth ? true : undefined, 60_000);
  const runtimeRef = join(options.workspace, ".cotal", "seat-records", space, `${caller.name}.runtime-ref`);
  assert.ok(!lstatSync(runtimeRef, { throwIfNoEntry: false }), "the fresh caller already has a release reference");
  return { pair, pid, instance, run, runId, goal, name, marker, claim, terminal, acceptance, exit, runtimeRef };
}

type OpenWake = Awaited<ReturnType<typeof armNativeWake>>;

async function proveOrderlyStop(options: InstalledWakeOptions, wake: OpenWake, release: () => void) {
  const { pid, instance, pair: { caller, seat }, goal, exit, terminal, acceptance, run, runId } = wake;
  await options.signal(pid, "SIGTERM");
  await exit();
  assert.equal(readReleasedSeatReference(options.workspace, options.space, caller.name)?.lifecycleUid, caller.lifecycleUid,
    "the orderly stop must release the original lifecycle");
  assert.equal(await terminal(), undefined, "the goal must still be open after the orderly stop");
  release();
  await awaitNativeEnd(wake);
  const next = await replacementManager(options, pid, instance);
  await awaitWakeFixture("the replacement Manager takes back the original caller", async () =>
    (await options.inventory(next.pid)).some(row => row.name === caller.name && row.lifecycleUid === caller.lifecycleUid && row.state === "running") ? true : undefined);
  console.log("orderly-stop-before-yield: release reference present, original caller taken back");
  await seat.reload();
  const end = await awaitWakeFixture("the replacement Manager settles the original goal", terminal, Math.max(1, goal.deadlineAt - Date.now()));
  assert.equal(end.state, "succeeded");
  assert.ok(end.ts < goal.deadlineAt && end.committer?.instanceId === instance && acceptance.value.acceptedEpoch !== undefined && end.committer.epoch > acceptance.value.acceptedEpoch,
    "the successor must settle the original goal before its deadline");
  assert.deepEqual(await options.fixture.withGoals(ctx => readGoalSpec(ctx, goal.ref)), acceptance);

  // An orderly stop can release the workflow driver. Its original caller can resume it from the journal.
  if ((await run.show(runId)).status?.state === "released") {
    const resumed = await installedWakeTool(seat, "resume-after-orderly-stop", "cotal_run", { verb: "resume", runId, instance });
    assert.ok(resumed.startsWith(`Resumed run ${runId} `), "the original caller could not resume its released workflow");
    console.log("orderly-stop-before-yield: original caller explicitly resumed the released workflow after goal settlement");
  }
  const settled = await awaitWakeFixture("the original workflow completes after the orderly stop", async () => {
    const view = await run.show(runId);
    assert.notEqual(view.status?.state, "failed", "the original workflow failed after the orderly stop");
    return view.status?.state === "completed" ? view : undefined;
  });
  assert.ok(settled.journal.some(row => row.kind === "step" && row.effect === "sleep" && row.outcome === "ok"));
  const turns = await readTurnEntries(options.fixture, wake);
  assert.deepEqual(turns.filter(entry => entry.state === "settled").map(entry => entry.status), ["ok"]);
  await assertOneNativeMessage(wake.pair, wake.marker, wake.claim);
  return next;
}

async function proveSigkill(options: InstalledWakeOptions, wake: OpenWake, release: () => void) {
  const { pid, instance, pair: { caller, seat }, goal, exit, terminal, acceptance, runtimeRef } = wake;
  await options.signal(pid, "SIGSTOP");
  let killed = false;
  let cutAt = 0;
  try {
    await awaitWakeFixture("the original Manager is frozen before the native response", () =>
      /^State:\s+T\b/m.test(readFileSync(`/proc/${pid}/status`, "utf8")) ? true : undefined);
    release();
    await awaitNativeEnd(wake);
    assert.equal(await terminal(), undefined, "SIGKILL must precede the Manager's terminal");
    cutAt = Date.now();
    await options.signal(pid, "SIGKILL");
    killed = true;
  } finally { if (!killed) await options.signal(pid, "SIGCONT"); }
  await exit();
  const hasRuntimeRef = lstatSync(runtimeRef, { throwIfNoEntry: false }) !== undefined;
  console.log(`sigkill-before-yield: .runtime-ref exists=${hasRuntimeRef ? "yes" : "no"}`);
  assert.ok(!hasRuntimeRef, "SIGKILL left a release reference, so this cell no longer shows the gap");
  const next = await replacementManager(options, pid, instance);
  const assertNotTakenBack = async () => {
    const rows = await options.inventory(next.pid);
    assert.ok(!rows.some(row => row.lifecycleUid === caller.lifecycleUid), "the replacement Manager took back the original caller after SIGKILL");
  };
  await assertNotTakenBack();
  assert.ok(Date.now() < goal.deadlineAt, "the SIGKILL observation needs time before the original deadline");
  assert.equal(await terminal(), undefined, "the replacement must face an open goal after SIGKILL");
  await seat.reload();
  const end = await awaitWakeFixture("the original goal expires after SIGKILL", async () => {
    await assertNotTakenBack();
    const fact = await terminal();
    assert.ok(fact === undefined || fact.ts >= goal.deadlineAt, "the goal settled before its original deadline after SIGKILL");
    if (fact === undefined) await delay(900);
    return fact;
  }, Math.max(1, goal.deadlineAt + TURN_ANSWER_RETENTION_MS + 30_000 - Date.now()))
    .finally(() => printSigkillDeadlineEvidence(options, wake, cutAt));
  // After SIGKILL the replacement Manager lacks custody and cannot save the answer; restart recovery changes this cell when it lands.
  assert.equal(end.state, "uncertain", "the original goal must end uncertain after SIGKILL");
  console.log("sigkill-before-yield: reached uncertain terminal state");
  assert.ok((end.data as { reason?: unknown } | undefined)?.reason === ANSWER_NOT_SAVED,
    "the original goal must record that the answer was not saved");
  console.log("sigkill-before-yield: reached answer-not-saved reason");
  assert.ok(end.ts >= goal.deadlineAt + TURN_ANSWER_RETENTION_MS,
    "the original goal must stay unsettled through the deadline and answer retention window");
  console.log("sigkill-before-yield: reached answer retention time");
  const ref = { endpoint: goal.ref.endpoint, token: turnHoldToken(goalKey(goal.ref)) };
  const hold = await options.fixture.withGoals(ctx => readCheckpointSettle(ctx.jsm, ctx.space, ref));
  assert.ok(hold?.settle === "resumed" && hold.ts < goal.deadlineAt,
    "the original goal's hold must have been resumed before its deadline");
  console.log("sigkill-before-yield: reached hold resumed before deadline");
  assert.deepEqual(await options.fixture.withGoals(ctx => readGoalSpec(ctx, goal.ref)), acceptance);
  const turns = await readTurnEntries(options.fixture, wake);
  assert.ok(turns.filter(entry => entry.state === "settled").length <= 1, "the run settled a second turn step");
  console.log("sigkill-before-yield: reached journal duplicate check");
  await assertOneNativeMessage(wake.pair, wake.marker, wake.claim);
  console.log("sigkill-before-yield: reached native message duplicate check");
  await assertNotTakenBack();
}

async function printSigkillDeadlineEvidence({ fixture, workspace }: InstalledWakeOptions, { goal }: OpenWake, cutAt: number): Promise<void> {
  try {
    const ref = { endpoint: goal.ref.endpoint, token: turnHoldToken(goalKey(goal.ref)) };
    const [hold, result, spec] = await fixture.withGoals(ctx => Promise.allSettled([
      readCheckpointSettle(ctx.jsm, ctx.space, ref),
      readGoalResult(ctx, goal.ref),
      readCheckpointSpec(ctx.kv, ref),
    ] as const));
    const settle = hold.status === "fulfilled" ? hold.value : undefined;
    const holdState = spec.status === "rejected" ? "unreadable" : spec.value === undefined ? "missing"
      : hold.status === "rejected" ? "unreadable" : settle?.settle ?? "unsettled";
    console.log(`sigkill-before-yield: deadline hold=${holdState}${settle && holdState === settle.settle ? ` offsetMs=${settle.ts - goal.deadlineAt}` : ""}`);
    const end = result.status === "fulfilled" ? result.value : undefined;
    const reason = (end?.data as { reason?: unknown } | undefined)?.reason;
    const reasonLabel = reason === "turn-deadline" ? reason
      : reason === ANSWER_NOT_SAVED ? "answer-not-saved"
      : reason === undefined ? "none" : "other";
    console.log(`sigkill-before-yield: goal state=${result.status === "rejected" ? "unreadable" : end?.state ?? "unsettled"} reason=${reasonLabel}${end ? ` offsetMs=${end.ts - goal.deadlineAt}` : ""}`);
  } catch {
    console.log("sigkill-before-yield: deadline hold=unreadable");
    console.log("sigkill-before-yield: goal state=unreadable reason=none");
  }
  printSigkillManagerLines(workspace, cutAt, goal.ref.goalId);
}

function printSigkillManagerLines(workspace: string, cutAt: number, goalId: string): void {
  const prefixes = /^(turn reconcile |! turn deadline\b|! answered )/;
  let printed = 0;
  for (const file of ["manager.log.1", "manager.log"]) {
    let text: string;
    try { text = readFileSync(join(workspace, file), "utf8"); }
    catch (error) {
      if (file === "manager.log" || (error as NodeJS.ErrnoException).code !== "ENOENT")
        console.log("sigkill-before-yield: replacement Manager log unreadable");
      continue;
    }
    for (const line of text.split("\n")) {
      const stamp = logTimePrefix.exec(line)?.[0];
      if (!stamp || Date.parse(stamp.trim()) < cutAt) continue;
      const message = line.slice(stamp.length);
      if (!prefixes.test(message)) continue;
      console.log(`${stamp}${sigkillManagerLine(message, goalId)}`);
      printed++;
    }
  }
  if (printed === 0) console.log("sigkill-before-yield: no matching replacement Manager lines observed");
}

function sigkillManagerLine(message: string, goalId: string): string {
  // Log tails can contain credentials, addresses, or arbitrary error text. Emit only fixed labels.
  const originalGoal = message.startsWith(`turn reconcile ${goalId}:`) ||
    message.startsWith(`! turn deadline terminal for ${goalId}:`) || message.startsWith(`! turn deadline sweep for ${goalId}:`) ||
    message.startsWith(`! answered ask relay ${goalId} reconciliation:`);
  if (message.startsWith("turn reconcile ")) {
    const adoption = /^turn reconcile [\w-]+: pending relay to [\w-]+\/[a-z0-9]+ adopted \(deadline (?:\d+|none)(?:; managedRun=(?:true|false))?\)$/.test(message);
    const outcome = adoption ? "pending relay adopted"
      : message.endsWith("left for its owner (never a cross-instance settle)") ? "different Manager instance"
      : message.includes("the relay record is garbled") ? "relay record garbled"
      : message.includes("the goal spec is unreadable") ? "goal spec unreadable"
      : message.includes("its deadline hold was never minted") ? "deadline hold missing"
      : "[details omitted]";
    return `turn reconcile originalGoal=${originalGoal}: ${outcome}`;
  }
  const prefix = message.startsWith("! turn deadline terminal") ? "! turn deadline terminal"
    : message.startsWith("! turn deadline") ? "! turn deadline sweep"
    : message.startsWith("! answered ask relay settlement") ? "! answered ask relay settlement" : "! answered ask relay reconciliation";
  const detail = /permission(?:s)? (?:denied|violation)/i.test(message) ? "permission denied"
    : message.includes("target lifecycle is retired/unknown") ? "target lifecycle retired or unknown"
    : message.includes("only a DUE checkpoint is owner-expired") ? "hold not due"
    : "[details omitted]";
  return `${prefix} originalGoal=${originalGoal}: ${detail}`;
}

async function awaitNativeEnd({ pair: { seat }, claim }: OpenWake) {
  await awaitWakeFixture("the original wake has a durable native end", async () => {
    const rows = await seat.messages();
    const at = rows.findIndex(row => row.type === "user");
    return at > 0 && rows[at]?.id === claim && rows.slice(0, at).some(row => row.type === "idle" && row.outcome === "succeeded") ? true : undefined;
  });
}

async function assertOneNativeMessage({ seat, other }: Awaited<ReturnType<typeof launchInstalledWakePair>>, marker: string, claim: string) {
  const wakeIds = async (target: typeof seat) => (await target.messages()).filter(row => row.type === "user" && row.text?.includes(marker)).map(row => row.id);
  assert.deepEqual(await wakeIds(seat), [claim], "the original caller must have one native wake message");
  assert.equal((await wakeIds(other)).length, 0, "the same-folder peer must have no native wake message");
}

type TurnEntry = { kind: string; name: string; occurrence: number; requestId?: string; external?: object; state: string; status?: string };

async function readTurnEntries(fixture: InstalledServiceSpace, wake: OpenWake): Promise<TurnEntry[]> {
  const rows = await fixture.withRunJournal(wake.runId, (planes, takeoverId) => readWakeJournal(planes, wake.runId, takeoverId));
  const entries = rows.flatMap(({ record }) => record.kind === "step" && (record.entry as TurnEntry).kind === "turn" ? [record.entry as TurnEntry] : []);
  assert.equal(entries.filter(entry => entry.state === "pending" && entry.external === undefined).length, 1, "the run started a second turn step");
  assert.ok(entries.every(entry => entry.name === wake.name && entry.occurrence === 0 && entry.requestId === wake.goal.ref.goalId),
    "the run changed the original turn identity");
  return entries;
}

async function replacementManager(options: InstalledWakeOptions, pid: number, instance: string) {
  return await awaitWakeFixture("replacement Manager answering", async () => {
    const manager = await options.manager();
    return manager?.state === "answering" && manager.pid && manager.pid !== pid && manager.managerVersion === options.version && manager.instanceId === instance
      ? { ...manager, pid: manager.pid } : undefined;
  }, 90_000);
}
