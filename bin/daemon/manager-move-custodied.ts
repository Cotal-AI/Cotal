/** Move a kept hosted Manager holding custodied or sleeping seats without ending any seat. */
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fetchIdpJwt, loadIdpSession } from "@cotal-ai/auth";
import { verifyGlobalEntry } from "@cotal-ai/cli/update";
import { findMesh, logicalExecutionEntry, seatRecordPath } from "@cotal-ai/workspace";
import { selectExecutionProgram } from "../cotal.js";
import { linuxManagerHost } from "./manager-host-linux.js";
import { managerStartupCode } from "./manager-start-failure.js";
import type { Live } from "./manager.js";
import type { MoverDeps, QuietPeriod } from "./manager-move.js";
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
  | { kind: "ready"; seats: Array<{ name: string; lifecycleUid: string }>; workflowsActive: boolean }
  | { kind: "workflow-effect-in-flight" }
  | { kind: "transition-workflow-active" }
  | { kind: "outside-custody" }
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
      return { kind: "ready", seats: [], workflowsActive: work.workflowsActive };
    }
    if (data.custody === "legacy" || agents.some(a => a.defaultAction !== "release-custody")) {
      return { kind: "outside-custody" };
    }
    if (data.custody !== "custodied") return { kind: "defer" };
    if (sleepers !== "none" || impact.lifecycleInFlight !== STATUS_READ || PENDING_WORK.some(field => impact[field] !== 0)) {
      return { kind: "defer" };
    }
    const work = await d.generationCall(child, randomUUID(), "inspect");
    if (!work || work.seats !== agents.length) return { kind: "defer" };
    if (work.workflowsActive && isTransitionCustodyChild(child)) return { kind: "transition-workflow-active" };
    if (work.workflowsActive && work.workflowEffectInFlight) return { kind: "workflow-effect-in-flight" };
    return { kind: "ready", seats: agents.map(({ name, lifecycleUid }) => ({ name, lifecycleUid })), workflowsActive: work.workflowsActive };
  } catch { return { kind: "defer" }; }
}

async function verifyAdoptedSeats(d: MoverDeps, l: Live, space: string, instance: string, expectedSeats: readonly { name: string; lifecycleUid: string }[]): Promise<void> {
  if (expectedSeats.length === 0) return;
  const deadline = Date.now() + ADOPT_VERIFY_MS;
  let missing = [...expectedSeats];
  while (Date.now() < deadline && !d.closed() && l.child) {
    try {
      const reply = await d.probe(l, instance);
      const impact = (reply.data as { stopImpact?: { agents?: unknown } } | undefined)?.stopImpact;
      const agents = parseImpactAgents(impact?.agents);
      if (reply.ok && agents) {
        const seen = new Set(agents.map(a => a.lifecycleUid));
        missing = expectedSeats.filter(seat => !seen.has(seat.lifecycleUid));
        if (missing.length === 0) return;
      }
    } catch { /* retry until deadline */ }
    if (Date.now() < deadline) await pause(ADOPT_POLL_MS);
  }
  if (missing.length > 0) {
    console.log(pendingAdoptionMessage(space, missing.map(seat => seat.name)));
  }
}

function pendingAdoptionMessage(space: string, names: readonly string[]): string {
  return `machine daemon: hosted Manager for ${space} has not adopted released seat(s) ${names.join(", ")} yet (reason adoption-pending); it keeps retrying in the background`;
}

async function runCustodiedPreflight(d: MoverDeps, space: string): Promise<boolean> {
  try {
    const mismatch = await d.mismatch();
    if (mismatch) return false;
    await d.prerequisites(space);
    if (d.probeReplacementBoot) await d.probeReplacementBoot(space);
    return true;
  } catch { return false; }
}

function scheduleCustodiedLaunchRetry(
  d: MoverDeps,
  l: Live,
  space: string,
  instance: string,
  expectedSeats: readonly { name: string; lifecycleUid: string }[],
  attempt: number,
  error: unknown,
): void {
  if (d.closed() || !existsSync(d.intent(space)) || l.child) return;
  if (l.timer) clearTimeout(l.timer);
  l.startupFailure = managerStartupCode(error);
  l.view = { ...l.view, state: "restarting", reason: d.reason(error), pid: undefined };
  d.notify();
  const delayMs = Math.min(LAUNCH_RETRY_CAP_MS, LAUNCH_RETRY_BASE_MS * 2 ** Math.min(attempt, 5));
  l.timer = setTimeout(() => {
    l.timer = undefined;
    if (d.closed() || !existsSync(d.intent(space)) || l.child) return;
    if (d.held()) {
      scheduleCustodiedLaunchRetry(d, l, space, instance, expectedSeats, attempt, error);
      return;
    }
    l.view = { ...l.view, state: "starting", reason: undefined, restarts: l.view.restarts + 1 };
    const task = d.launch(l).finally(() => { if (l.starting === task) l.starting = undefined; });
    l.starting = task;
    void task.then(
      async () => {
        await verifyAdoptedSeats(d, l, space, instance, expectedSeats);
        l.moveRetryAt = undefined;
        d.notify();
      },
      (retryError: unknown) => {
        if (retryError instanceof ManagerUnitIdentityTimeout) { d.failed(l, retryError); return; }
        scheduleCustodiedLaunchRetry(d, l, space, instance, expectedSeats, attempt + 1, retryError);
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
  expectedSeats: readonly { name: string; lifecycleUid: string }[],
): Promise<void> {
  l.stopping = false;
  if (d.closed() || !existsSync(d.intent(space))) return;
  if (d.held()) { l.view = { ...l.view, state: "restarting" }; return; }
  l.view = { ...l.view, state: "starting", reason: undefined, restarts: l.view.restarts + 1 };
  const task = d.launch(l).finally(() => { if (l.starting === task) l.starting = undefined; });
  l.starting = task;
  try {
    await task;
    await verifyAdoptedSeats(d, l, space, instance, expectedSeats);
    l.moveRetryAt = undefined;
  } catch (error) {
    if (error instanceof ManagerUnitIdentityTimeout) { d.failed(l, error); return; }
    if (d.launchRetainedOld && !d.closed() && existsSync(d.intent(space)) && !l.child) {
      console.log(`machine daemon: replacement Manager for ${space} did not start; starting the previous retained Manager runtime to recover its released seats`);
      const recovery = d.launchRetainedOld(l).finally(() => { if (l.starting === recovery) l.starting = undefined; });
      l.starting = recovery;
      try {
        await recovery;
        await verifyAdoptedSeats(d, l, space, instance, expectedSeats);
        l.moveRetryAt = undefined;
        return;
      } catch (recoveryError) {
        if (recoveryError instanceof ManagerUnitIdentityTimeout) { d.failed(l, recoveryError); return; }
      }
    }
    scheduleCustodiedLaunchRetry(d, l, space, instance, expectedSeats, 0, error);
  }
}

/** One tick for an older kept hosted Manager that holds custodied or sleeping seats. */
export function createCustodiedMover(
  d: MoverDeps,
  clock: () => number,
  makeQuiet: () => QuietPeriod,
) {
  const reportedOutside = new WeakSet<ManagerChild>();
  const reportedTransitionWorkflow = new WeakSet<ManagerChild>();
  const reportedWorkflowStuck = new WeakSet<ManagerChild>();
  const workflowArms = new WeakMap<ManagerChild, { attempt: string; armedAt: number }>();
  const disarmWorkflow = async (child: ManagerChild) => {
    const armed = workflowArms.get(child);
    if (!armed) return;
    workflowArms.delete(child);
    try { await d.generationCall(child, armed.attempt, "abort"); d.retries.settle(child, armed.attempt); }
    catch (error) { d.retries.keep(child, armed.attempt, error); }
    d.resume();
  };
  return async (l: Live, child: ManagerChild, current: () => boolean): Promise<void> => {
    const space = l.view.space, instance = l.view.instanceId!;
    const state = await readCustodiedEligibility(d, l, child, space, instance);
    l.moveBlock = undefined;
    if (state.kind === "outside-custody") {
      l.quiet = undefined;
      await disarmWorkflow(child);
      if (!reportedOutside.has(child)) {
        reportedOutside.add(child);
        console.log(`machine daemon: hosted Manager for ${space} holds seats outside custody; leaving it running`);
      }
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
    const now = clock();
    if (state.kind === "workflow-effect-in-flight") {
      l.quiet = undefined;
      const existing = workflowArms.get(child);
      if (!existing) {
        if (!current() || now < (l.moveRetryAt ?? 0)) return;
        const attempt = randomUUID();
        try {
          await d.generationCall(child, attempt, "arm-workflow-gate");
          workflowArms.set(child, { attempt, armedAt: now });
        } catch (error) {
          if (error instanceof GenerationRefusalError && error.op === "arm-workflow-gate") {
            console.log(`machine daemon: hosted Manager for ${space} refused arm-workflow-gate (${error.reason})`);
          }
          l.moveRetryAt = now + MOVE_RETRY_MS;
        }
        return;
      }
      if (now - existing.armedAt >= WORKFLOW_DEFER_CAP_MS) {
        await disarmWorkflow(child);
        l.moveRetryAt = now + MOVE_RETRY_MS;
        if (!reportedWorkflowStuck.has(child)) {
          reportedWorkflowStuck.add(child);
          console.log(`machine daemon: a workflow step on the hosted Manager for ${space} has not returned in 10 minutes`);
        }
      }
      return;
    }
    if (l.quietAt !== undefined && now - l.quietAt > QUIET_GAP_MS) l.quiet = undefined;
    l.quietAt = now;
    const ready = (l.quiet ??= makeQuiet()).observe(state.kind === "ready", now);
    if (!current() || !ready || state.kind !== "ready" || now < (l.moveRetryAt ?? 0)) return;
    l.quiet = undefined;
    if (!(await runCustodiedPreflight(d, space))) {
      await disarmWorkflow(child);
      l.moveRetryAt = clock() + MOVE_RETRY_MS;
      d.notify();
      return;
    }
    const armed = workflowArms.get(child);
    workflowArms.delete(child);
    await executeCustodiedMove(d, l, child, current, clock, space, instance, state.seats, armed?.attempt, state.workflowsActive);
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

async function stopForCustodiedMove(d: MoverDeps, l: Live, child: ManagerChild, attempt: string, expectedCount: number, workflowsActive: boolean): Promise<"stopped" | "still-answering" | "stopping"> {
  if (expectedCount === 0 && !workflowsActive) {
    await d.stop(l);
    return "stopped";
  }
  if (isTransitionCustodyChild(child)) {
    const exited = d.stopCooperative ? (await d.stopCooperative(l)) !== false : (await d.stop(l), true);
    if (exited) return "stopped";
    try {
      const alive = await d.generationCall(child, randomUUID(), "inspect");
      if (alive !== undefined) return "still-answering";
    } catch { /* Manager entered shutdown; wait on exit watcher */ }
    return "stopping";
  }
  await d.generationCall(child, attempt, "release-custody");
  await d.stop(l);
  return "stopped";
}

async function executeCustodiedMove(
  d: MoverDeps,
  l: Live,
  child: ManagerChild,
  current: () => boolean,
  clock: () => number,
  space: string,
  instance: string,
  expectedSeats: readonly { name: string; lifecycleUid: string }[],
  armedAttempt?: string,
  workflowsActive = false,
): Promise<void> {
  const attempt = armedAttempt ?? randomUUID();
  let fenced = armedAttempt !== undefined;
  const abort = async () => {
    if (!fenced) return;
    fenced = false;
    try { await d.generationCall(child, attempt, "abort"); d.retries.settle(child, attempt); }
    catch (error) { d.retries.keep(child, attempt, error); }
    l.stopping = false;
    d.notify(); // the agent list, unreadable while the Manager was held, is back
    d.resume();
    if (!l.child && !l.starting && !l.timer && !d.closed() && !d.held()) d.schedule(l);
  };
  let finished!: () => void;
  const prepareMark = () => { l.moving ??= new Promise<void>(resolve => { finished = resolve; }); };
  const releaseMark = () => { const done = finished; l.moving = undefined; done?.(); };
  try {
    if (!current() || l.starting || l.child !== child || d.closed() || d.held()) return;
    d.retries.local(attempt);
    d.attempts.set(child, attempt);
    prepareMark();
    fenced = true;
    l.stopping = true;
    const didArm = armedAttempt !== undefined || workflowsActive;
    if (workflowsActive && armedAttempt === undefined) await armBeforeHold(d, child, attempt);
    try {
      await d.generationCall(child, attempt, "hold-service");
    } catch (error) {
      if (!didArm && !isTransitionCustodyChild(child) && error instanceof GenerationRefusalError && error.op === "hold-service" && error.reason === "effect-in-flight") {
        await armBeforeHold(d, child, attempt);
        await d.generationCall(child, attempt, "hold-service");
      } else {
        throw error;
      }
    }
    const work = await d.generationCall(child, randomUUID(), "inspect");
    const stillReady =
      child.connected && !d.closed() && !d.held() && l.child === child &&
      work !== undefined && !work.workflowEffectInFlight && work.seats === expectedSeats.length &&
      readBlockingCustodiedSleepers(d.root(space), space) === "none";
    if (!stillReady) {
      await abort();
      l.moveRetryAt = clock() + MOVE_RETRY_MS;
      return;
    }
    const stopState = await stopForCustodiedMove(d, l, child, attempt, expectedSeats.length, work?.workflowsActive === true);
    if (stopState === "still-answering") {
      await abort();
      l.moveRetryAt = clock() + MOVE_RETRY_MS;
      return;
    }
    if (stopState === "stopping") {
      l.moveRetryAt = clock() + MOVE_RETRY_MS;
      return;
    }
    d.attempts.delete(child);
    d.resume();
    await launchAfterCustodiedStop(d, l, space, instance, expectedSeats);
  } catch (error) {
    if (error instanceof GenerationRefusalError) {
      console.log(`machine daemon: hosted Manager for ${space} refused ${error.op} (${error.reason})`);
    }
    l.moveRetryAt = clock() + MOVE_RETRY_MS;
    if (l.child === child) { await abort(); void d.refresh(space).catch(() => {}); }
  } finally { releaseMark(); }
  d.notify();
}
