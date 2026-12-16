import type { RunHostDrive } from "@cotal-ai/core";

export interface GatedHostedRun {
  readonly drive?: RunHostDrive;
}

export type WorkflowReleaseOutcome = "ok" | "effect-in-flight" | "handover-unsupported" | "not-armed" | "another-attempt";

export const DEFAULT_WORKFLOW_GATE_MS = 600_000;

/** Attempt-bound workflow effect gate for Manager moves (A1-A4, E1). */
export class WorkflowHandoverGate {
  private attempt: string | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private idleUnsubs: Array<() => void> = [];

  hasEffectInFlight(launchingSize: number, runs: Iterable<GatedHostedRun>): boolean {
    if (launchingSize > 0) return true;
    for (const run of runs) {
      if (run.drive?.effectInFlight?.() === true) return true;
    }
    return false;
  }

  /** Synchronously gate every live drive's next effect without holding service admission.
   *  Re-arming under the same attemptId is an idempotent no-op that keeps the existing bound. */
  arm(
    attemptId: string,
    boundMs: number,
    launchingSize: () => number,
    runs: () => Iterable<GatedHostedRun>,
    setWorkflowStartsHeld: (held: boolean) => void,
    onParked?: () => void,
  ): boolean {
    if (this.attempt && this.attempt !== attemptId) return false;
    if (this.attempt === attemptId) return true;
    this.attempt = attemptId;
    setWorkflowStartsHeld(true);
    let notified = false;
    const maybeNotify = () => {
      if (notified || this.attempt !== attemptId) return;
      if (this.hasEffectInFlight(launchingSize(), runs())) return;
      notified = true;
      onParked?.();
    };
    for (const run of runs()) {
      run.drive?.gateEffects?.(true, attemptId);
      const unsub = run.drive?.onEffectsIdle?.(maybeNotify);
      if (unsub) this.idleUnsubs.push(unsub);
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.disarm(attemptId, runs(), setWorkflowStartsHeld);
    }, boundMs);
    this.timer.unref?.();
    if (!this.hasEffectInFlight(launchingSize(), runs())) queueMicrotask(maybeNotify);
    return true;
  }

  /** Disarm the gate and unpark every live drive; refuses a foreign attemptId. */
  disarm(attemptId: string | undefined, runs: Iterable<GatedHostedRun>, setWorkflowStartsHeld: (held: boolean) => void): boolean {
    if (attemptId !== undefined && this.attempt && this.attempt !== attemptId) return false;
    const wasArmed = this.attempt !== undefined;
    this.clearHandles();
    if (wasArmed) setWorkflowStartsHeld(false);
    for (const run of runs) run.drive?.gateEffects?.(false);
    return true;
  }

  /** True when neither the gate nor any live drive is already armed to another attempt. */
  canHold(attemptId: string, runs: Iterable<GatedHostedRun>): boolean {
    if (this.attempt !== undefined && this.attempt !== attemptId) return false;
    for (const run of runs) {
      const armed = run.drive?.handoverArmedAttempt?.();
      if (armed !== undefined && armed !== attemptId) return false;
    }
    return true;
  }

  /** Synchronously check zero in-flight effects, require handover support and matching armed attempt on every live drive before releasing any, then release all under attemptId. */
  releaseAll(attemptId: string, launchingSize: number, runs: Iterable<GatedHostedRun>): WorkflowReleaseOutcome {
    const live = [...runs];
    if (this.attempt !== undefined && this.attempt !== attemptId) return "another-attempt";
    if (this.hasEffectInFlight(launchingSize, live)) return "effect-in-flight";
    for (const run of live) {
      if (run.drive && (!run.drive.releaseForHandover || !run.drive.handoverArmedAttempt)) return "handover-unsupported";
    }
    for (const run of live) {
      if (!run.drive) continue;
      const armed = run.drive.handoverArmedAttempt!();
      if (armed === undefined) return "not-armed";
      if (armed !== attemptId) return "another-attempt";
    }
    for (const run of live) {
      if (run.drive && !run.drive.releaseForHandover!("the hosting manager is moving", attemptId)) {
        throw new Error("workflow handover release invariant violated: drive refused after preflight");
      }
    }
    return "ok";
  }

  stop(): void {
    this.clearHandles();
  }

  private clearHandles(): void {
    this.attempt = undefined;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    for (const unsub of this.idleUnsubs.splice(0)) unsub();
  }
}
