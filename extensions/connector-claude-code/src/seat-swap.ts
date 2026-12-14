import { assertCapabilityEquality, type ClaudeNegotiatedCapabilities, type ClaudeSupervisorGuards } from "./seat-guards.js";
import type { ClaudeHandoffState, ClaudeWorkerHandle } from "./seat-surface.js";
import { loadCandidateClaudeWorker, parseUpgradeRequest, type LoadedClaudeWorker, type OwnClaudeAnchor } from "./worker-loader.js";

export interface ClaudeSwapDeps {
  readonly anchor: OwnClaudeAnchor;
  readonly stageRoot: string;
  readonly guards: ClaudeSupervisorGuards;
  readonly negotiated: () => ClaudeNegotiatedCapabilities;
  readonly enterToolGate: () => Promise<() => void>;
  readonly drainHooks: () => Promise<void>;
  readonly inFlightHookCount: () => number;
  getWorker(): ClaudeWorkerHandle;
  getWorkerId(): number;
  getLoaded(): LoadedClaudeWorker | undefined;
  instantiate(mod: LoadedClaudeWorker["mod"], workerId: number, handoff: ClaudeHandoffState): ClaudeWorkerHandle;
  commitWorker(worker: ClaudeWorkerHandle, workerId: number, loaded: LoadedClaudeWorker | undefined): void;
  isStopping(): boolean;
  warn(msg: string): void;
}

interface PendingUpgrade {
  readonly targetVersion: string;
  readonly workerSha256: string;
  readonly staged: LoadedClaudeWorker;
}

export function createClaudeSwapCoordinator(deps: ClaudeSwapDeps) {
  let chain: Promise<unknown> = Promise.resolve();
  let pending: PendingUpgrade | undefined;
  let nextWorkerId = 2;

  const hasLatch = (): boolean =>
    deps.guards.openPermissionCount() > 0 ||
    deps.inFlightHookCount() > 0 ||
    deps.getWorker().hasActiveLatch();

  async function rollbackToPrevious(
    oldWorkerId: number,
    oldLoaded: LoadedClaudeWorker | undefined,
    handoff: ClaudeHandoffState,
    failedNext: ClaudeWorkerHandle | undefined,
    failedStaged: LoadedClaudeWorker,
  ): Promise<void> {
    if (failedNext) await failedNext.abortSwap().catch(() => {});
    failedStaged.cleanup();
    if (!oldLoaded) return;
    const restoredId = nextWorkerId++;
    const restored = deps.instantiate(oldLoaded.mod, restoredId, handoff);
    deps.guards.activateWorker(restoredId);
    await restored.startFromHandoff();
    deps.commitWorker(restored, restoredId, oldLoaded);
    deps.guards.retireWorker(oldWorkerId);
  }

  async function executeCutover(targetVersion: string, workerSha256: string, staged: LoadedClaudeWorker): Promise<Record<string, unknown>> {
    if (deps.isStopping()) { staged.cleanup(); return { ok: false, error: "Claude host is shutting down" }; }
    const oldWorker = deps.getWorker();
    const oldWorkerId = deps.getWorkerId();
    const oldLoaded = deps.getLoaded();
    if (oldWorker.version === targetVersion) {
      staged.cleanup();
      return { ok: true, version: targetVersion };
    }
    if (hasLatch()) {
      pending?.staged.cleanup();
      pending = { targetVersion, workerSha256, staged };
      return { ok: true, latched: true, version: oldWorker.version };
    }

    const releaseGate = await deps.enterToolGate();
    let gateReleased = false;
    const openGate = (): void => { if (!gateReleased) { gateReleased = true; releaseGate(); } };
    try {
      await oldWorker.beginSwapDrain();
      await deps.drainHooks();
      if (deps.isStopping()) {
        oldWorker.cancelSwapDrain();
        staged.cleanup();
        return { ok: false, error: "Claude host is shutting down" };
      }
      if (hasLatch()) {
        oldWorker.cancelSwapDrain();
        pending?.staged.cleanup();
        pending = { targetVersion, workerSha256, staged };
        return { ok: true, latched: true, version: oldWorker.version };
      }

      const handoff = await oldWorker.suspendForHandoff();
      const candidateId = nextWorkerId++;
      let nextWorker: ClaudeWorkerHandle | undefined;
      try {
        nextWorker = deps.instantiate(staged.mod, candidateId, handoff);
        assertCapabilityEquality(deps.negotiated(), nextWorker.capabilities);
        deps.guards.retireWorker(oldWorkerId);
        deps.guards.activateWorker(candidateId);
        await nextWorker.startFromHandoff();
        deps.commitWorker(nextWorker, candidateId, staged);
        openGate();
        oldLoaded?.cleanup();
        return { ok: true, version: nextWorker.version };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        deps.warn(`live move to ${targetVersion} failed (${msg}); rolling back`);
        deps.guards.retireWorker(candidateId);
        await rollbackToPrevious(oldWorkerId, oldLoaded, handoff, nextWorker, staged);
        openGate();
        return { ok: false, error: msg, rolledBack: true, version: deps.getWorker().version };
      }
    } finally {
      openGate();
    }
  }

  function runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = chain.then(fn, fn);
    chain = next.then(() => undefined, () => undefined);
    return next;
  }

  return {
    async handleUpgrade(frame: Record<string, unknown>): Promise<Record<string, unknown>> {
      return runSerialized(async () => {
        const current = deps.getWorker().version;
        const { targetVersion, workerSha256 } = parseUpgradeRequest(frame, current);
        const staged = loadCandidateClaudeWorker(deps.anchor, deps.stageRoot, { currentVersion: current, targetVersion, workerSha256 });
        return executeCutover(targetVersion, workerSha256, staged);
      });
    },
    onLatchCleared(): void {
      if (!pending || deps.isStopping() || hasLatch()) return;
      const item = pending;
      pending = undefined;
      void runSerialized(() => executeCutover(item.targetVersion, item.workerSha256, item.staged)).catch((err) => {
        deps.warn(`latched live move failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    },
    cleanup(): void {
      pending?.staged.cleanup();
      pending = undefined;
    },
  };
}
