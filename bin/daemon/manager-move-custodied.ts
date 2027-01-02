/** Move a kept hosted Manager holding custodied or sleeping seats without ending any seat. */
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fetchIdpJwt, loadIdpSession } from "@cotal-ai/auth";
import { verifyGlobalEntry } from "@cotal-ai/cli/update";
import { reopensAfterSleep } from "@cotal-ai/cli/update-rest";
import { findMesh, logicalExecutionEntry, seatRecordPath } from "@cotal-ai/workspace";
import { selectExecutionProgram } from "../cotal.js";
import { linuxManagerHost } from "./manager-host-linux.js";
import { managerStartupCode } from "./manager-start-failure.js";
import type { Live } from "./manager.js";
import type { MoverDeps, QuietPeriod } from "./manager-move.js";
import { hostedAsker, type AgentRest } from "./manager-rest.js";
import { clearMoveNote, pruneMoveNote } from "./manager-move-note.js";
import { ManagerUnit, ManagerUnitIdentityTimeout, type ManagerChild } from "./manager-unit.js";
import { GenerationRefusalError, type HostedGenerationWork } from "./manager-children.js";

const STATUS_READ = 1;
const MOVE_RETRY_MS = 300_000;
const QUIET_GAP_MS = 20_000;
const ADOPT_VERIFY_MS = 30_000;
const ADOPT_POLL_MS = 250;
const LAUNCH_RETRY_BASE_MS = 1_000;
const LAUNCH_RETRY_CAP_MS = 30_000;
const WORKFLOW_DEFER_CAP_MS = 600_000;
const TRANSITION_CUSTODY_VERSION = "0.206.0";
const PENDING_WORK = ["reservedLaunches", "retirementsPending", "deprovisioningInFlight", "staticReconciliationInFlight"] as const;

const isTransitionCustodyChild = (child: ManagerChild): boolean =>
  child instanceof ManagerUnit && child.version === TRANSITION_CUSTODY_VERSION;

const lacksGateOps = (child: ManagerChild, work: HostedGenerationWork): boolean => isTransitionCustodyChild(child) || work.knowsGate !== true;

type BlockingSleepers = "none" | "waking" | "unreadable";
type Eligibility =
  | { kind: "ready"; seatUids: string[]; workflowsActive: boolean }
  | { kind: "workflow-effect-in-flight" }
  | { kind: "transition-workflow-active" }
  | { kind: "outside-custody"; seatUids: string[] }
  | { kind: "defer" };

const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** Verify the replacement entry and confirm IdP auth without writing idp-sessions.json or claiming any seat. */
export async function probeReplacementManagerBoot(home: string, version: string, space: string): Promise<void> {
  const logical = logicalExecutionEntry();
  if (logical) {
    const pkgDir = dirname(dirname(logical));
    if (basename(pkgDir) === "cotal-ai") {
      const selected = selectExecutionProgram(pkgDir);
      verifyGlobalEntry(dirname(selected.root), version);
    }
  }
  const entry = findMesh(space);
  if (!entry || entry.mode !== "user" || entry.userAuth?.remote !== true) {
    throw new Error("hosted Managers require a registered user-auth participant space");
  }
  const session = loadIdpSession(home, entry.userAuth.idp.url);
  if (!session) throw new Error("the daemon has no sign-in for this space's provider");
  await fetchIdpJwt(entry.userAuth.idp.url, session.token);
  if (process.platform === "linux") await linuxManagerHost.assertAvailable();
}

/** What a move takes from this computer: the trial start of the replacement, and the way to put agents to sleep. */
export const hostedMovePorts = (home: string, version: string): Pick<MoverDeps, "probeReplacementBoot" | "rest"> => ({
  probeReplacementBoot: space => probeReplacementManagerBoot(home, version, space),
  rest: { asker: hostedAsker(home), reopens: reopensAfterSleep },
});

/** Whether on-disk seat records block a custodied move. Live, ended, and durable asleep seats do not block; waking or unreadable records do. */
export function readBlockingCustodiedSleepers(root: string, space: string): BlockingSleepers {
  try {
    if (!lstatSync(join(root, ".cotal"), { throwIfNoEntry: false })?.isDirectory()) return "unreadable";
    const dir = dirname(seatRecordPath(root, space, "-"));
    let names: string[];
    try { names = readdirSync(dir); }
    catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? "none" : "unreadable"; }
    for (const file of names.filter(name => name.endsWith(".json"))) {
      const record = JSON.parse(readFileSync(seatRecordPath(root, space, file.slice(0, -".json".length)), "utf8")) as { version?: unknown; state?: unknown };
      if (record?.version === "cotal-seat-record/v1") continue;
      if (record?.version !== "cotal-seat-record/v2") return "unreadable";
      if (record.state === "live" || record.state === "ended" || record.state === "asleep") continue;
      if (record.state === "waking") return "waking";
      return "unreadable";
    }
    return "none";
  } catch { return "unreadable"; }
}

function parseImpactAgents(raw: unknown): Array<{ name: string; lifecycleUid: string; defaultAction: string }> | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: Array<{ name: string; lifecycleUid: string; defaultAction: string }> = [];
  for (const row of raw) {
    if (!row || typeof row !== "object") return undefined;
    const { name, lifecycleUid, defaultAction } = row as { name?: unknown; lifecycleUid?: unknown; defaultAction?: unknown };
    if (typeof name !== "string" || typeof lifecycleUid !== "string" || typeof defaultAction !== "string") return undefined;
    out.push({ name, lifecycleUid, defaultAction });
  }
  return out;
}

async function readCustodiedEligibility(
  d: MoverDeps,
  l: Live,
  child: ManagerChild,
  space: string,
  instance: string,
): Promise<Eligibility> {
  try {
    const sleepers = readBlockingCustodiedSleepers(d.root(space), space);
    const reply = await d.probe(l, instance);
    if (!reply.ok || !reply.data || typeof reply.data !== "object") return { kind: "defer" };
    const data = reply.data as { custody?: unknown; stopImpact?: Record<string, unknown> };
    const impact = data.stopImpact;
    if (!impact || impact.agentScope !== "manager" || impact.maintenance !== "active" || impact.resumeRequired !== false || impact.stopping !== false) {
      return { kind: "defer" };
    }
    const agents = parseImpactAgents(impact.agents);
    if (!agents) return { kind: "defer" };
    if (agents.length === 0) {
      const rows = l.agents?.state === "read" ? l.agents.agents : undefined;
      if (!rows || rows.length > 0 || sleepers !== "none" || impact.lifecycleInFlight !== STATUS_READ || PENDING_WORK.some(field => impact[field] !== 0)) {
        return { kind: "defer" };
      }
      const work = await d.generationCall(child, randomUUID(), "inspect");
      if (!work || work.seats !== 0) return { kind: "defer" };
      if (work.workflowsActive && lacksGateOps(child, work)) return { kind: "transition-workflow-active" };
      if (work.workflowsActive && work.workflowEffectInFlight) return { kind: "workflow-effect-in-flight" };
      return { kind: "ready", seatUids: [], workflowsActive: work.workflowsActive };
    }
    if (data.custody === "legacy" || agents.some(a => a.defaultAction !== "release-custody")) {
      return { kind: "outside-custody", seatUids: agents.map(({ lifecycleUid }) => lifecycleUid) };
    }
    if (data.custody !== "custodied") return { kind: "defer" };
    if (sleepers !== "none" || impact.lifecycleInFlight !== STATUS_READ || PENDING_WORK.some(field => impact[field] !== 0)) {
      return { kind: "defer" };
    }
    const work = await d.generationCall(child, randomUUID(), "inspect");
    if (!work || work.seats !== agents.length) return { kind: "defer" };
    if (work.workflowsActive && isTransitionCustodyChild(child)) return { kind: "transition-workflow-active" };
    if (work.workflowsActive && work.workflowEffectInFlight) return { kind: "workflow-effect-in-flight" };
    return { kind: "ready", seatUids: agents.map(({ lifecycleUid }) => lifecycleUid), workflowsActive: work.workflowsActive };
  } catch { return { kind: "defer" }; }
}

async function countUnadoptedSeats(d: MoverDeps, l: Live, instance: string, seatUids: readonly string[]): Promise<number> {
  if (seatUids.length === 0) return 0;
  const deadline = Date.now() + ADOPT_VERIFY_MS;
  let missing = seatUids.length;
  while (Date.now() < deadline && !d.closed() && l.child) {
    try {
      const reply = await d.probe(l, instance);
      const impact = (reply.data as { stopImpact?: { agents?: unknown } } | undefined)?.stopImpact;
      const agents = parseImpactAgents(impact?.agents);
      if (reply.ok && agents) {
        const seen = new Set(agents.map(a => a.lifecycleUid));
        missing = seatUids.filter(uid => !seen.has(uid)).length;
        if (missing === 0) return 0;
      }
    } catch { /* retry until deadline */ }
    if (Date.now() < deadline) await pause(ADOPT_POLL_MS);
  }
  return missing;
}

function pendingAdoption(count: number): string {
  return count === 0 ? "" : ` Adoption is unconfirmed for ${count} released ${count === 1 ? "seat" : "seats"}.`;
}

const PREFLIGHT_FAILURE = {
  "installed version check": "The installed version could not be verified.",
  "replacement prerequisites": "Replacement prerequisites could not be confirmed.",
  "replacement boot check": "Replacement boot check failed.",
} as const;
const MOVE_FAILURE = {
  "before service hold": "The move was superseded.",
  "workflow gate": "The workflow gate could not be confirmed.",
  "service hold": "The service hold was not confirmed.",
  "second look": "The Manager's state could not be confirmed after the hold.",
  "custody release": "Custody release was not confirmed.",
  "stop": "The old Manager's exit was not confirmed.",
  "workflow drain": "A workflow step has not returned in 10 minutes.",
  "replacement launch": "The replacement Manager did not start.",
} as const;
type MoveBlock = {
  stage: keyof typeof PREFLIGHT_FAILURE | keyof typeof MOVE_FAILURE;
  reason: string;
};

/** What would keep the replacement from starting, checked while the old Manager still answers. */
export async function runCustodiedPreflight(d: MoverDeps, space: string): Promise<MoveBlock | undefined> {
  let stage: keyof typeof PREFLIGHT_FAILURE = "installed version check";
  try {
    if (await d.mismatch()) return { stage, reason: "The connectors do not match the installed version." };
    stage = "replacement prerequisites";
    await d.prerequisites(space);
    stage = "replacement boot check";
    await d.probeReplacementBoot?.(space);
  } catch { return { stage, reason: PREFLIGHT_FAILURE[stage] }; }
}

function recordBlockedMove(
  d: MoverDeps, l: Live, child: ManagerChild,
  block: MoveBlock, { waitingForExit = false, log }: { waitingForExit?: boolean; log?: string } = {},
): void {
  console.log(log ?? `machine daemon: hosted Manager for ${l.view.space} did not move (${block.stage}). ${block.reason}`);
  if (l.child === child) {
    const next = `The Manager did not move. ${block.reason}`;
    if (waitingForExit) l.moveBlock = { child, kind: "waiting-for-exit", next };
    else if (!d.closed() && !d.held() && l.moveRetryAt !== undefined) {
      l.moveBlock = { child, kind: "custodied", until: l.moveRetryAt,
        next: `${next} The background service waits at least ${MOVE_RETRY_MS / 60_000} minutes before trying again.` };
    }
  }
  d.notify();
}

function recordMoveError(d: MoverDeps, l: Live, child: ManagerChild, stage: keyof typeof MOVE_FAILURE, error: unknown): void {
  if (error instanceof GenerationRefusalError) {
    const refusal = `refused ${error.op} (${error.reason})`;
    recordBlockedMove(d, l, child, { stage, reason: `The old Manager ${refusal}.` }, {
      log: `machine daemon: hosted Manager for ${l.view.space} ${refusal}`,
    });
  } else {
    recordBlockedMove(d, l, child, { stage, reason: MOVE_FAILURE[stage] });
  }
}

function scheduleCustodiedLaunchRetry(
  d: MoverDeps,
  l: Live,
  space: string,
  instance: string,
  seatUids: readonly string[],
  attempt: number,
  error: unknown,
): void {
  if (d.closed() || !existsSync(d.intent(space)) || l.child) return;
  if (l.timer) clearTimeout(l.timer);
  l.startupFailure = managerStartupCode(error);
  l.view = { ...l.view, state: "restarting", reason: "The replacement Manager did not start.", pid: undefined };
  d.notify();
  const delayMs = Math.min(LAUNCH_RETRY_CAP_MS, LAUNCH_RETRY_BASE_MS * 2 ** Math.min(attempt, 5));
  l.timer = setTimeout(() => {
    l.timer = undefined;
    if (d.closed() || !existsSync(d.intent(space)) || l.child) return;
    if (d.held()) {
      scheduleCustodiedLaunchRetry(d, l, space, instance, seatUids, attempt, error);
      return;
    }
    l.view = { ...l.view, state: "starting", reason: undefined, restarts: l.view.restarts + 1 };
    const task = d.launch(l).finally(() => { if (l.starting === task) l.starting = undefined; });
    l.starting = task;
    void task.then(
      async () => {
        const missing = await countUnadoptedSeats(d, l, instance, seatUids);
        if (missing > 0) console.log(`machine daemon: hosted Manager for ${space} after restart.${pendingAdoption(missing)}`);
        l.moveRetryAt = undefined;
        d.notify();
      },
      (retryError: unknown) => {
        if (retryError instanceof ManagerUnitIdentityTimeout) { d.failed(l, retryError); return; }
        scheduleCustodiedLaunchRetry(d, l, space, instance, seatUids, attempt + 1, retryError);
      },
    );
  }, delayMs);
  l.timer.unref?.();
}

async function launchAfterCustodiedStop(
  d: MoverDeps,
  l: Live,
  space: string,
  instance: string,
  seatUids: readonly string[],
): Promise<string> {
  l.stopping = false;
  if (d.closed() || !existsSync(d.intent(space))) return "The old Manager exited. No replacement was requested.";
  if (d.held()) { l.view = { ...l.view, state: "restarting" }; return "The old Manager exited. Replacement is deferred during the service hold."; }
  l.view = { ...l.view, state: "starting", reason: undefined, restarts: l.view.restarts + 1 };
  const task = d.launch(l).finally(() => { if (l.starting === task) l.starting = undefined; });
  l.starting = task;
  try {
    const view = await task;
    const missing = await countUnadoptedSeats(d, l, instance, seatUids);
    l.moveRetryAt = undefined;
    if (view.state !== "answering") return "The old Manager exited. The replacement is not answering.";
    return `The replacement started.${pendingAdoption(missing)}`;
  } catch (error) {
    if (error instanceof ManagerUnitIdentityTimeout) { d.failed(l, error); return "The replacement unit did not confirm its identity."; }
    if (d.launchRetainedOld && !d.closed() && existsSync(d.intent(space)) && !l.child) {
      const recovery = d.launchRetainedOld(l).finally(() => { if (l.starting === recovery) l.starting = undefined; });
      l.starting = recovery;
      try {
        await recovery;
        const missing = await countUnadoptedSeats(d, l, instance, seatUids);
        l.moveRetryAt = undefined;
        return `The replacement did not start. The previous Manager runtime restarted.${pendingAdoption(missing)}`;
      } catch (recoveryError) {
        if (recoveryError instanceof ManagerUnitIdentityTimeout) { d.failed(l, recoveryError); return "The previous Manager runtime did not confirm its identity."; }
      }
    }
  scheduleCustodiedLaunchRetry(d, l, space, instance, seatUids, 0, error);
    return "The old Manager exited. The replacement did not start.";
  }
}

/** One tick for an older kept hosted Manager that holds custodied or sleeping seats. */
export function createCustodiedMover(
  d: MoverDeps,
  clock: () => number,
  makeQuiet: () => QuietPeriod,
  rest?: AgentRest,
) {
  const reportedOutside = new WeakSet<ManagerChild>();
  const reportedTransitionWorkflow = new WeakSet<ManagerChild>();
  const workflowArms = new WeakMap<ManagerChild, { attempt: string; armedAt: number }>();
  const disarmWorkflow = async (child: ManagerChild) => {
    const armed = workflowArms.get(child);
    if (!armed) return;
    workflowArms.delete(child);
    try { await d.generationCall(child, armed.attempt, "abort"); d.retries.settle(child, armed.attempt); }
    catch { d.retries.keep(child, armed.attempt); }
    d.resume();
  };
  return async (l: Live, child: ManagerChild, current: () => boolean): Promise<void> => {
    const space = l.view.space, instance = l.view.instanceId!;
    const state = await readCustodiedEligibility(d, l, child, space, instance);
    if (l.child !== child) return;
    const now = clock();
    const ineligible = state.kind === "outside-custody" && !d.rest || state.kind === "transition-workflow-active";
    pruneMoveNote(l, d.notify, now, ineligible ? "none" : "custodied");
    if (state.kind === "outside-custody") {
      l.quiet = undefined;
      await disarmWorkflow(child);
      if (!reportedOutside.has(child)) {
        reportedOutside.add(child);
        console.log(`machine daemon: hosted Manager for ${space} holds seats outside custody; leaving it running`);
      }
      rest?.begin(l, child, state.seatUids, current);
      return;
    }
    if (state.kind === "transition-workflow-active") {
      l.quiet = undefined;
      if (child instanceof ManagerUnit && !reportedTransitionWorkflow.has(child)) {
        reportedTransitionWorkflow.add(child);
        console.log(`machine daemon: hosted Manager for ${space} runs ${child.version} with an active workflow; no move was started`);
      }
      return;
    }
    if (state.kind === "workflow-effect-in-flight") {
      l.quiet = undefined;
      const existing = workflowArms.get(child);
      if (!existing) {
        if (!current() || now < (l.moveRetryAt ?? 0)) return;
        clearMoveNote(l, d.notify);
        const attempt = randomUUID();
        try {
          await d.generationCall(child, attempt, "arm-workflow-gate");
          workflowArms.set(child, { attempt, armedAt: now });
        } catch (error) {
          l.moveRetryAt = now + MOVE_RETRY_MS;
          recordMoveError(d, l, child, "workflow gate", error);
        }
        return;
      }
      if (now - existing.armedAt >= WORKFLOW_DEFER_CAP_MS) {
        await disarmWorkflow(child);
        l.moveRetryAt = now + MOVE_RETRY_MS;
        recordBlockedMove(d, l, child, { stage: "workflow drain", reason: MOVE_FAILURE["workflow drain"] }, {
          log: `machine daemon: a workflow step on the hosted Manager for ${space} has not returned in 10 minutes`,
        });
      }
      return;
    }
    if (l.quietAt !== undefined && now - l.quietAt > QUIET_GAP_MS) l.quiet = undefined;
    l.quietAt = now;
    const quiet = (l.quiet ??= makeQuiet()).observe(state.kind === "ready", now);
    const ready = quiet || state.kind === "ready" && rest?.asleep(l, child) === true;
    if (!current() || !ready || state.kind !== "ready" || now < (l.moveRetryAt ?? 0)) return;
    clearMoveNote(l, d.notify);
    l.quiet = undefined;
    rest?.trying(l, child);
    const blocked = await runCustodiedPreflight(d, space);
    if (blocked) {
      await disarmWorkflow(child);
      l.moveRetryAt = clock() + MOVE_RETRY_MS;
      recordBlockedMove(d, l, child, blocked);
      return;
    }
    if (!current() || l.starting || l.child !== child || d.closed() || d.held()) {
      workflowArms.delete(child);
      console.log(`machine daemon: hosted Manager for ${space} did not move (before service hold). ${MOVE_FAILURE["before service hold"]}`);
      return;
    }
    const armed = workflowArms.get(child);
    workflowArms.delete(child);
    await executeCustodiedMove(d, l, child, clock, space, instance, state.seatUids, armed?.attempt, state.workflowsActive);
  };
}

async function armBeforeHold(d: MoverDeps, child: ManagerChild, attempt: string): Promise<void> {
  await d.generationCall(child, attempt, "arm-workflow-gate");
  const deadline = Date.now() + 1_000;
  for (;;) {
    const work = await d.generationCall(child, randomUUID(), "inspect");
    if (!work?.workflowEffectInFlight || Date.now() >= deadline) return;
    await pause(25);
  }
}

async function stopForCustodiedMove(d: MoverDeps, l: Live, child: ManagerChild, cooperative: boolean): Promise<"stopped" | "still-answering" | "stopping"> {
  if (!cooperative || !d.stopCooperative) {
    await d.stop(l);
    return "stopped";
  }
  if ((await d.stopCooperative(l)) !== false) return "stopped";
  try {
    if (await d.generationCall(child, randomUUID(), "inspect") !== undefined) return "still-answering";
  } catch { /* The exit watcher will confirm shutdown. */ }
  return "stopping";
}

type SecondLook = { work: HostedGenerationWork } | { block: MoveBlock };

function checkAfterHold(d: MoverDeps, l: Live, child: ManagerChild, work: HostedGenerationWork | undefined, expectedCount: number): SecondLook {
  const stage = "second look";
  if (!l.child) return { block: { stage, reason: "The old Manager exited before the move could finish." } };
  if (l.child !== child) return { block: { stage, reason: "A different Manager now owns the space." } };
  if (d.closed() || d.held()) return { block: { stage, reason: "The background service deferred the move." } };
  if (!child.connected || !work) return { block: { stage, reason: MOVE_FAILURE[stage] } };
  if (work.workflowEffectInFlight) return { block: { stage, reason: "A workflow effect was in flight." } };
  if (work.seats !== expectedCount) {
    return { block: { stage, reason: `The seat count changed from ${expectedCount} to ${work.seats}.` } };
  }
  const sleepers = readBlockingCustodiedSleepers(d.root(l.view.space), l.view.space);
  if (sleepers !== "none") {
    return { block: { stage, reason: sleepers === "waking" ? "A seat was waking." : "Seat records could not be read." } };
  }
  return { work };
}

async function executeCustodiedMove(
  d: MoverDeps,
  l: Live,
  child: ManagerChild,
  clock: () => number,
  space: string,
  instance: string,
  seatUids: readonly string[],
  armedAttempt?: string,
  workflowsActive = false,
): Promise<void> {
  const attempt = armedAttempt ?? randomUUID();
  let fenced = armedAttempt !== undefined;
  const abort = async () => {
    if (!fenced) return;
    fenced = false;
    try { await d.generationCall(child, attempt, "abort"); d.retries.settle(child, attempt); }
    catch { d.retries.keep(child, attempt); }
    if (l.child && l.child !== child) return;
    // A space that was turned off meanwhile stays off: its removal set `stopping` and stops the Manager.
    const hosted = existsSync(d.intent(space));
    if (hosted) l.stopping = false;
    d.resume();
    if (hosted && !l.child && !l.starting && !l.timer && !d.closed() && !d.held()) d.schedule(l);
  };
  let finished!: () => void;
  const prepareMark = () => { l.moving ??= new Promise<void>(resolve => { finished = resolve; }); };
  const releaseMark = () => { const done = finished; l.moving = undefined; done?.(); };
  let stage: keyof typeof MOVE_FAILURE = "service hold";
  try {
    d.retries.local(attempt);
    d.attempts.set(child, attempt);
    prepareMark();
    fenced = true;
    l.stopping = true;
    const didArm = armedAttempt !== undefined || workflowsActive;
    if (workflowsActive && armedAttempt === undefined) {
      stage = "workflow gate";
      await armBeforeHold(d, child, attempt);
      stage = "service hold";
    }
    try {
      await d.generationCall(child, attempt, "hold-service");
    } catch (error) {
      if (!didArm && !isTransitionCustodyChild(child) && error instanceof GenerationRefusalError && error.op === "hold-service" && error.reason === "effect-in-flight") {
        stage = "workflow gate";
        await armBeforeHold(d, child, attempt);
        stage = "service hold";
        await d.generationCall(child, attempt, "hold-service");
      } else {
        throw error;
      }
    }
    stage = "second look";
    const work = await d.generationCall(child, randomUUID(), "inspect");
    const secondLook = checkAfterHold(d, l, child, work, seatUids.length);
    if ("block" in secondLook) {
      await abort();
      if (l.child === child) l.moveRetryAt = clock() + MOVE_RETRY_MS;
      recordBlockedMove(d, l, child, secondLook.block);
      return;
    }
    const hasWork = seatUids.length > 0 || secondLook.work.workflowsActive;
    const cooperative = hasWork && isTransitionCustodyChild(child);
    if (hasWork && !cooperative) {
      stage = "custody release";
      await d.generationCall(child, attempt, "release-custody");
    }
    stage = "stop";
    const stopState = await stopForCustodiedMove(d, l, child, cooperative);
    if (stopState !== "stopped") {
      const stopping = stopState === "stopping";
      if (!stopping) await abort();
      const reason = stopping ? "Waiting for the old Manager to exit." : "The old Manager still answers.";
      if (l.child === child) l.moveRetryAt = clock() + MOVE_RETRY_MS;
      if (!stopping && l.child === child && !l.stopping && l.view.state === "stopping") {
        // Parent IPC answered; status still has to verify that the Manager is serving again.
        l.view = { ...l.view, state: "starting" };
      }
      recordBlockedMove(d, l, child, { stage, reason }, { waitingForExit: stopping });
      if (!stopping && l.child === child && !l.stopping) await d.refresh(space).catch(() => {});
      return;
    }
    fenced = false;
    d.attempts.delete(child);
    d.resume();
    stage = "replacement launch";
    const outcome = await launchAfterCustodiedStop(d, l, space, instance, seatUids);
    console.log(`machine daemon: hosted Manager move for ${space}. ${outcome}`);
  } catch (error) {
    if (l.child === child) l.moveRetryAt = clock() + MOVE_RETRY_MS;
    if (l.child === child) await abort();
    recordMoveError(d, l, child, stage, error);
    if (l.child === child) void d.refresh(space).catch(() => {});
    return;
  } finally { releaseMark(); }
  d.notify();
}
