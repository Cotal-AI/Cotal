import type { Manager } from "./manager.js";
import { DEFAULT_WORKFLOW_GATE_MS } from "./run-hosting-gate.js";
import { serviceHoldRefusal } from "./service-hold-reason.js";

/** Closed refusal reasons carried on every ok:false reply to hold-service and release-custody. */
export type GenerationRefusalReason =
  | "effect-in-flight"
  | "not-active"
  | "another-attempt"
  | "no-hold"
  | "seat-release-unconfirmed"
  | "handover-unsupported"
  | "not-armed";

type GenerationManager = Pick<
  Manager,
  | "hostedRunId"
  | "hostedSeatCount"
  | "hostedWorkflowEffectInFlight"
  | "armWorkflowGate"
  | "disarmWorkflowGate"
  | "releaseWorkflowsForMove"
  | "releaseCustodiedSeats"
  | "reclaimReleasedSeats"
  | "holdWorkflowStarts"
  | "holdServiceAdmission"
  | "preparePreservation"
  | "abortPreservation"
  | "preservationAttemptId"
>;

const GENERATION_OPS = ["inspect", "hold-workflows", "arm-workflow-gate", "hold-service", "release-custody", "prepare", "abort"] as const;

/** The account that a hosted Manager was registered with, by this computer's own key for it, and what the Manager's space calls that person.
 *  A person has another name in every space, so nobody but the Manager there can tell which one it is. */
export interface ManagerPerson { readonly account: string; readonly owner: string }

/** Answer only on the owning daemon's private parent channel. */
export function parentGenerationHandler(mgr: GenerationManager, send: (frame: object) => void, runsFor?: () => ManagerPerson | undefined) {
  let pending = Promise.resolve();
  let workflowHold: string | undefined, preservation: string | undefined, serviceHold: string | undefined;
  let custodyReleased: string | undefined, workflowGate: string | undefined;

  const disarmGate = (attemptId?: string): void => {
    if (!workflowGate) return;
    const owner = workflowGate;
    workflowGate = undefined;
    mgr.disarmWorkflowGate(attemptId ?? owner);
  };
  const reclaimIfReleased = async (): Promise<void> => {
    if (!custodyReleased) return;
    custodyReleased = undefined;
    await mgr.reclaimReleasedSeats().catch(() => {});
  };

  return (frame: { kind?: unknown; attemptId?: unknown; op?: unknown; reason?: unknown }) => {
    if (frame.kind === "machine-supervisor-changed") return pending = pending.then(async () => {
      await reclaimIfReleased();
      disarmGate();
      if (preservation) { mgr.abortPreservation(preservation); preservation = undefined; }
      if (workflowHold) { mgr.holdWorkflowStarts(false); workflowHold = undefined; }
      if (serviceHold) { await mgr.holdServiceAdmission(false); serviceHold = undefined; }
    });
    if (frame.kind !== "machine-generation" || typeof frame.attemptId !== "string" || !GENERATION_OPS.includes(String(frame.op) as (typeof GENERATION_OPS)[number])) return;
    const attemptId = frame.attemptId;
    const reply = (ok: boolean, seats?: number, runId?: string, extra?: Record<string, unknown>) =>
      send({ kind: "machine-generation-result", attemptId, op: frame.op, ok, ...(seats === undefined ? {} : { seats }), ...(runId === undefined ? {} : { runId }), ...(extra ?? {}) });
    const refuseWithReason = (reason: GenerationRefusalReason, extra?: Record<string, unknown>) =>
      reply(false, undefined, undefined, { ...(extra ?? {}), reason });
    return pending = pending.then(async () => {
      try {
        if (frame.op === "inspect") {
          const runId = mgr.hostedRunId(), person = runsFor?.();
          reply(!runId, mgr.hostedSeatCount(), runId, { effectInFlight: mgr.hostedWorkflowEffectInFlight(), appStartHold: true, ...(person ? { person } : {}) });
          return;
        }
        if ([workflowHold, preservation, serviceHold, custodyReleased, workflowGate].some(held => held && held !== attemptId)) {
          if (frame.op === "arm-workflow-gate" || frame.op === "hold-service" || frame.op === "release-custody") { refuseWithReason("another-attempt"); return; }
          throw new Error("another parent attempt holds the manager");
        }
        if (frame.op === "abort") {
          await reclaimIfReleased();
          disarmGate(attemptId);
          if (preservation) { mgr.abortPreservation(attemptId); preservation = undefined; }
          if (workflowHold) { mgr.holdWorkflowStarts(false); workflowHold = undefined; }
          if (serviceHold) { await mgr.holdServiceAdmission(false); serviceHold = undefined; }
        } else if (frame.op === "hold-workflows") {
          if (!mgr.holdWorkflowStarts(true)) { reply(false, mgr.hostedSeatCount(), mgr.hostedRunId()); return; }
          workflowHold = attemptId;
        } else if (frame.op === "arm-workflow-gate") {
          if (workflowGate === attemptId) { reply(true); return; }
          const onParked = () => send({ kind: "machine-generation-event", attemptId, event: "workflows-parked" });
          if (!mgr.armWorkflowGate(attemptId, DEFAULT_WORKFLOW_GATE_MS, onParked)) { refuseWithReason("another-attempt"); return; }
          workflowGate = attemptId;
        } else if (frame.op === "hold-service") {
          if (!await mgr.holdServiceAdmission(true, attemptId, serviceHoldRefusal(frame.reason))) {
            refuseWithReason(mgr.hostedWorkflowEffectInFlight() ? "effect-in-flight" : "not-active");
            return;
          }
          serviceHold = attemptId;
        } else if (frame.op === "release-custody") {
          if (serviceHold !== attemptId) { refuseWithReason("no-hold"); return; }
          if (mgr.hostedWorkflowEffectInFlight()) { refuseWithReason("effect-in-flight"); return; }
          custodyReleased = attemptId;
          const result = await mgr.releaseCustodiedSeats();
          if (!result.ok) {
            refuseWithReason("seat-release-unconfirmed", { counts: result.counts, words: result.words });
            return;
          }
          const workflowRelease = mgr.releaseWorkflowsForMove(attemptId);
          if (workflowRelease !== "ok") {
            await reclaimIfReleased();
            refuseWithReason(workflowRelease, { counts: result.counts, words: result.words });
            return;
          }
          reply(true, undefined, undefined, { counts: result.counts, words: result.words });
          return;
        } else {
          const before = mgr.hostedRunId();
          if (before) { reply(false, mgr.hostedSeatCount(), before); return; }
          preservation = attemptId;
          const plan = await mgr.preparePreservation(attemptId).catch((error: unknown) => {
            // Refused before the fence closed, the Manager has no such attempt and an abort has nothing to take back.
            if (mgr.preservationAttemptId !== attemptId) preservation = undefined;
            throw error;
          });
          const runId = mgr.hostedRunId();
          if (!plan.ok || plan.inventory.agents.length !== 0 || runId) {
            mgr.abortPreservation(attemptId);
            preservation = undefined;
            reply(false, runId ? mgr.hostedSeatCount() : undefined, runId);
            return;
          }
        }
        reply(true);
      } catch {
        if (frame.op === "arm-workflow-gate") refuseWithReason("another-attempt");
        else if (frame.op === "hold-service") refuseWithReason("not-active");
        else if (frame.op === "release-custody") refuseWithReason("seat-release-unconfirmed");
        else reply(false);
      }
    });
  };
}
