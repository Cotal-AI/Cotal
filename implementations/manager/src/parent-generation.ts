import type { Manager } from "./manager.js";

/** Answer only on the owning daemon's private parent channel. */
export function parentGenerationHandler(mgr: Pick<Manager, "hostedRunId" | "hostedSeatCount" | "holdWorkflowStarts" | "holdServiceAdmission" | "preparePreservation" | "abortPreservation">, send: (frame: object) => void) {
  let pending = Promise.resolve();
  let workflowHold: string | undefined, preservation: string | undefined, serviceHold: string | undefined;
  return (frame: { kind?: unknown; attemptId?: unknown; op?: unknown }) => {
    if (frame.kind === "machine-supervisor-changed") return pending = pending.then(async () => {
      if (preservation) { mgr.abortPreservation(preservation); preservation = undefined; }
      if (workflowHold) { mgr.holdWorkflowStarts(false); workflowHold = undefined; }
      if (serviceHold) { await mgr.holdServiceAdmission(false); serviceHold = undefined; }
    });
    if (frame.kind !== "machine-generation" || typeof frame.attemptId !== "string" || !["inspect", "hold-workflows", "hold-service", "prepare", "abort"].includes(String(frame.op))) return;
    const attemptId = frame.attemptId;
    const reply = (ok: boolean, seats?: number, runId?: string) => send({ kind: "machine-generation-result", attemptId, op: frame.op, ok, ...(seats === undefined ? {} : { seats }), ...(runId === undefined ? {} : { runId }) });
    return pending = pending.then(async () => {
      try {
        if (frame.op === "inspect") { const runId = mgr.hostedRunId(); reply(!runId, mgr.hostedSeatCount(), runId); return; }
        if ([workflowHold, preservation, serviceHold].some(held => held && held !== attemptId)) throw new Error("another parent attempt holds the manager");
        if (frame.op === "abort") {
          if (preservation) { mgr.abortPreservation(attemptId); preservation = undefined; }
          if (workflowHold) { mgr.holdWorkflowStarts(false); workflowHold = undefined; }
          if (serviceHold) { await mgr.holdServiceAdmission(false); serviceHold = undefined; }
        } else if (frame.op === "hold-workflows") {
          if (!mgr.holdWorkflowStarts(true)) { reply(false, mgr.hostedSeatCount(), mgr.hostedRunId()); return; }
          workflowHold = attemptId;
        } else if (frame.op === "hold-service") {
          if (!await mgr.holdServiceAdmission(true)) { reply(false); return; }
          serviceHold = attemptId;
        } else {
          const before = mgr.hostedRunId();
          if (before) { reply(false, mgr.hostedSeatCount(), before); return; }
          preservation = attemptId;
          const plan = await mgr.preparePreservation(attemptId);
          const runId = mgr.hostedRunId();
          if (!plan.ok || plan.inventory.agents.length !== 0 || runId) {
            mgr.abortPreservation(attemptId);
            preservation = undefined;
            reply(false, runId ? mgr.hostedSeatCount() : undefined, runId);
            return;
          }
        }
        reply(true);
      } catch { reply(false); }
    });
  };
}
