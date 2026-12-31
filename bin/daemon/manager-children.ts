/** Child control for the daemon's hosted Managers: the parent-IPC generation call, probe-session
 *  close, bounded child retirement, and the per-space record scan. createHostedManagers builds them
 *  once over its closure. */
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { drainAndClose, isDerivedOwner } from "@cotal-ai/core";
import { isConnectRefusal, spaceFromSegment, workflowUpdateWait } from "@cotal-ai/workspace";
import { managerCleanupFile } from "./manager-cleanup.js";
import { clearMoveNote } from "./manager-move-note.js";
import type { Live, ProbeSession } from "./manager.js";
import { ManagerUnit, type ManagerChild } from "./manager-unit.js";
import type { ManagerInvocation } from "./manager-withdrawal.js";

/** What the child-control helpers read from createHostedManagers. Both are bound once before the
 *  helpers are built and never reassigned. */
export interface HostedManagerChildrenDeps {
  home: string;
  notify: () => void;
}

export class HostedWorkflowsActive extends Error {
  constructor(readonly space: string, readonly runId?: string) { super(workflowUpdateWait(space, runId)); }
}

const GENERATION_REFUSAL_REASONS = new Set([
  "effect-in-flight",
  "not-active",
  "another-attempt",
  "no-hold",
  "seat-release-unconfirmed",
  "handover-unsupported",
  "not-armed",
]);

export type GenerationRefusalWord =
  | "effect-in-flight"
  | "not-active"
  | "another-attempt"
  | "no-hold"
  | "seat-release-unconfirmed"
  | "handover-unsupported"
  | "not-armed"
  | "unstated";

export type GenerationRefusalReasonWord = GenerationRefusalWord | "timed-out" | "channel-unavailable";

/** Map any parent-IPC refusal reason onto the closed word set; older Managers without one read as "unstated". */
export function parseGenerationRefusalReason(raw: unknown): GenerationRefusalWord {
  return typeof raw === "string" && GENERATION_REFUSAL_REASONS.has(raw) ? (raw as GenerationRefusalWord) : "unstated";
}

export class GenerationRefusalError extends Error {
  constructor(
    readonly op: "arm-workflow-gate" | "hold-service" | "release-custody",
    readonly reason: GenerationRefusalReasonWord,
  ) {
    super(`hosted Manager refused ${op} (${reason})`);
  }
}

/** `knowsGate` is parsed from the child's own inspect answer and never sent: a boolean `effectInFlight` there is how a child shows it knows the gate operations.
 *  `appStartHold` says that the child starts no agent of an app that is being signed out. `person` is the account on this computer that the
 *  child was registered with, by the computer's own key for it, and what the child's space calls that person. */
export type HostedGenerationWork = { seats: number; workflowsActive: boolean; workflowEffectInFlight?: boolean; knowsGate?: true; appStartHold?: true; person?: { readonly account: string; readonly owner: string }; runId?: string };
type StartupDeadline = { reason: string; lastLine?: string; log: (reason: string) => void };
export interface HostedManagerChildren {
  /** `reason` goes only with a `hold-service`; a Manager that knows it tells refused work why it is held. */
  generationCall: (child: ManagerChild, attemptId: string, op: "inspect" | "hold-workflows" | "arm-workflow-gate" | "hold-service" | "release-custody" | "prepare" | "abort", reason?: "update") => Promise<HostedGenerationWork | undefined>;
  isRateLimited: (error: unknown) => boolean;
  closeProbeSession: (l: Live, expected?: ProbeSession) => void;
  stopChild: (l: Live, deadline?: StartupDeadline, requestedByCotal?: boolean) => Promise<string | undefined>;
  stopChildCooperative: (l: Live) => Promise<boolean>;
  spaces: (refusals?: boolean) => string[];
}

function personIn(value: unknown): HostedGenerationWork["person"] {
  const { account, owner } = (value ?? {}) as Record<string, unknown>;
  return typeof account === "string" && /^[0-9a-f]{64}$/.test(account) && typeof owner === "string" && isDerivedOwner(owner) ? { account, owner } : undefined;
}

async function awaitChildExit(exited: Promise<void>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([exited.then(() => true), new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), ms); })]); }
  finally { if (timer) clearTimeout(timer); }
}

/** The retained Manager that a removal of its space is about, confirmed by the system. Where none runs, there is nothing to wait for: a caller
 *  that waits anyway gives one the time to begin. */
export function hostToWithdraw(l: Live | undefined): Promise<ManagerInvocation | undefined> | undefined {
  return l?.child instanceof ManagerUnit ? confirmedHost(l, l.child) : undefined;
}

/** A stop that is already under way can end the Manager while the system is asked, and then there is none. */
async function confirmedHost(l: Live, unit: ManagerUnit): Promise<ManagerInvocation | undefined> {
  try { return await unit.withdrawalTarget(); }
  catch (error) {
    await l.stopTask?.catch(() => {});
    if (l.child) throw error;
    return undefined;
  }
}

/** The child-control helpers over one daemon's hosted Managers. Bodies read their deps by the closure's names. */
export function hostedManagerChildren(deps: HostedManagerChildrenDeps): HostedManagerChildren {
  const { home, notify } = deps;
  const generationCall: HostedManagerChildren["generationCall"] = (child, attemptId, op, reason) => new Promise((resolve, reject) => {
    if (child instanceof ManagerUnit ? !child.connected : child.exitCode !== null || child.signalCode !== null) {
      if (op === "hold-service") reject(new Error("the hosted Manager disconnected before confirming its seat hold"));
      else resolve(undefined);
      return;
    }
    const finish = (error?: Error) => {
      clearTimeout(timer);
      child.off("message", receive);
      error ? reject(error) : resolve(work);
    };
    const receive = (raw: unknown) => {
      const frame = raw as { kind?: unknown; attemptId?: unknown; op?: unknown; ok?: unknown; seats?: unknown; runId?: unknown; effectInFlight?: unknown; appStartHold?: unknown; person?: unknown; counts?: unknown; words?: unknown; reason?: unknown } | null;
      if (frame?.kind === "machine-generation-result" && frame.attemptId === attemptId && frame.op === op) {
        // A confirmed seat count with ok:false identifies workflow work, not an unreadable fence.
        const seats = typeof frame.seats === "number" && Number.isSafeInteger(frame.seats) && frame.seats >= 0 ? frame.seats : undefined;
        const runId = typeof frame.runId === "string" && /^run-[a-f0-9]{32}$/.test(frame.runId) ? frame.runId : undefined;
        if (op === "inspect") {
          if (seats === undefined || typeof frame.ok !== "boolean") { finish(new Error("hosted Manager did not confirm its seat count")); return; }
          const person = personIn(frame.person);
          work = { seats, workflowsActive: !frame.ok, ...(frame.effectInFlight === true ? { workflowEffectInFlight: true } : {}), ...(typeof frame.effectInFlight === "boolean" ? { knowsGate: true as const } : {}), ...(frame.appStartHold === true ? { appStartHold: true as const } : {}), ...(person ? { person } : {}), runId };
          finish();
          return;
        }
        if (op === "release-custody") {
          const counts = frame.counts as { held?: unknown; notHeld?: unknown; noReply?: unknown } | undefined;
          const words = frame.words;
          const valid =
            frame.ok === true &&
            typeof counts?.held === "number" && Number.isSafeInteger(counts.held) && counts.held >= 0 &&
            counts.notHeld === 0 && counts.noReply === 0 &&
            Array.isArray(words) && words.length === counts.held && words.every((w) => w === "held");
          finish(valid ? undefined : new GenerationRefusalError(op, parseGenerationRefusalReason(frame.reason)));
          return;
        }
        if ((op === "prepare" || op === "hold-workflows") && frame.ok === false && seats !== undefined) { work = { seats, workflowsActive: true, runId }; finish(); return; }
        if ((op === "hold-service" || op === "arm-workflow-gate") && frame.ok === false) { finish(new GenerationRefusalError(op, parseGenerationRefusalReason(frame.reason))); return; }
        finish(frame.ok === true ? undefined : new Error("hosted Manager still holds seats or cannot confirm an idle preservation fence"));
      }
    };
    let work: HostedGenerationWork | undefined;
    const timeoutMs = op === "release-custody" ? 15_000 : 10_000;
    const timer = setTimeout(() => finish(op === "arm-workflow-gate" ? new GenerationRefusalError(op, "timed-out") : new Error("hosted Manager did not confirm the generation request; retrying without stopping it")), timeoutMs);
    child.on("message", receive);
    child.send({ kind: "machine-generation", attemptId, op, ...(reason ? { reason } : {}) }, (error) => {
      if (error) finish(op === "arm-workflow-gate" ? new GenerationRefusalError(op, "channel-unavailable") : new Error("hosted Manager parent channel is unavailable"));
    });
  });
  const isRateLimited = (error: unknown): boolean =>
    (isConnectRefusal(error) && error.native?.code === "RATE_LIMITED")
    || (error instanceof Error && ((error as { code?: unknown }).code === "rate-limited" || /RATE_LIMITED|over its limit of \d+ connects a minute/.test(error.message)));
  const closeProbeSession = (l: Live, expected?: ProbeSession) => {
    const current = l.probeSession;
    if (!current || (expected && current !== expected)) return;
    l.probeSession = undefined;
    void drainAndClose(current.nc, 2000).catch(() => {});
  };
  function stopChild(l: Live, deadline?: StartupDeadline, requestedByCotal = true): Promise<string | undefined> {
    return l.stopTask ??= stopChildOnce(l, deadline, requestedByCotal).finally(() => { l.stopTask = undefined; });
  }
  async function stopChildOnce(l: Live, deadline: StartupDeadline | undefined, requestedByCotal: boolean): Promise<string | undefined> {
    l.asking?.abort();
    closeProbeSession(l);
    const child = l.child;
    if (!child) return;
    // Entering retirement is not a new Manager observation.
    l.view = { ...l.view, state: "stopping" };
    clearMoveNote(l, notify);
    // Retirement and deregistration need broker round trips even with no seats. Observe over
    // parent IPC before disconnecting, then allow five seconds per seat, capped at one minute.
    let seats: number | undefined;
    if (child.connected) {
      try { seats = (await generationCall(child, randomUUID(), "inspect"))?.seats; }
      catch { /* Unknown inventory receives the ceiling, never an assumed empty inventory. */ }
    }
    const graceMs = seats === undefined ? 60_000 : Math.min(60_000, 15_000 + seats * 5000);
    let requested = false;
    if (child instanceof ManagerUnit) {
      try { requested = await child.stop(requestedByCotal); }
      catch { requested = await child.signal("SIGTERM"); }
    }
    else if (child.connected) {
      child.send({ kind: "manager-unit-stop", requested: requestedByCotal }, () => { if (child.connected) child.disconnect(); });
      requested = true;
    }
    // Signal only this retained ChildProcess. Never rediscover a child from a recorded pid.
    if (await awaitChildExit(l.exited!, graceMs)) l.view = { ...l.view, lastStop: "graceful" };
    else {
      if (child instanceof ManagerUnit ? await child.signal("SIGTERM") : child.exitCode === null && child.signalCode === null && child.kill("SIGTERM")) requested = true;
      if (await awaitChildExit(l.exited!, 2000)) l.view = { ...l.view, lastStop: "terminated" };
      else {
        if (child instanceof ManagerUnit ? await child.signal("SIGKILL") : child.exitCode === null && child.signalCode === null && child.kill("SIGKILL")) requested = true;
        if (!(await awaitChildExit(l.exited!, 2000))) throw new Error("the daemon's owned Manager child did not confirm exit after SIGKILL");
        l.view = { ...l.view, lastStop: "killed" };
      }
    }
    l.child = undefined;
    l.agents = undefined;
    if (child instanceof ManagerUnit && !child.stopEndingConfirmed)
      throw new Error("the Manager ended, but a seat ending could not be saved and the agent may start again after a computer restart");
    const deadlineReason = requested ? deadline?.reason : undefined;
    if (deadline && deadlineReason) {
      const detail = deadline.lastLine ? `${deadlineReason}. Last startup line: ${deadline.lastLine}` : deadlineReason;
      l.view = { ...l.view, lastExit: detail };
      deadline.log(`${detail}\n`);
    }
    notify();
    return deadlineReason;
  }
  async function stopChildCooperative(l: Live): Promise<boolean> {
    closeProbeSession(l);
    const child = l.child;
    if (!child) return true;
    l.view = { ...l.view, state: "stopping" };
    let seats: number | undefined;
    if (child.connected) {
      try { seats = (await generationCall(child, randomUUID(), "inspect"))?.seats; }
      catch { /* Unknown inventory receives the ceiling. */ }
    }
    const graceMs = seats === undefined ? 60_000 : Math.min(60_000, 15_000 + seats * 5000);
    if (child instanceof ManagerUnit) {
      try { await child.stop(true); }
      catch { await child.signal("SIGTERM"); }
    } else if (child.connected) child.send({ kind: "manager-unit-stop", requested: true }, () => { if (child.connected) child.disconnect(); });
    if (!(await awaitChildExit(l.exited!, graceMs))) return false;
    l.view = { ...l.view, lastStop: "graceful" };
    l.child = undefined;
    l.agents = undefined;
    notify();
    return true;
  }
  const spaces = (refusals = false): string[] => {
    let entries: string[];
    try { entries = readdirSync(join(home, "daemon")); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
    return entries.flatMap((entry) => {
      const space = spaceFromSegment(entry);
      if (space === undefined || !lstatSync(join(home, "daemon", entry)).isDirectory()) return [];
      const intent = join(home, "daemon", entry, "manager-host.json");
      const cleanup = managerCleanupFile(home, space);
      if (refusals && existsSync(`${intent}.withdrawn`)) return [space];
      const path = existsSync(intent) ? intent : refusals && existsSync(cleanup) ? cleanup : refusals ? join(home, "daemon", entry, "manager-refusal.json") : intent;
      if (!existsSync(path)) return [];
      return [space];
    });
  };
  return { generationCall, isRateLimited, closeProbeSession, stopChild, stopChildCooperative, spaces };
}
