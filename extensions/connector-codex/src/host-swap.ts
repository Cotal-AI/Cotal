import type { CodexHandoffState, CodexSupervisorSurface, CodexWorkerHandle } from "./host-surface.js";
import { loadCandidateWorker, parseUpgradeRequest, type LoadedCodexWorker, type OwnWorkerAnchor } from "./worker-loader.js";

export interface SwapCoordinatorDeps {
  readonly anchor: OwnWorkerAnchor;
  readonly codexHome: string;
  readonly surface: CodexSupervisorSurface;
  getWorker(): CodexWorkerHandle;
  getLoaded(): LoadedCodexWorker;
  commitWorker(worker: CodexWorkerHandle, loaded: LoadedCodexWorker): void;
  isStopping(): boolean;
  log(msg: string): void;
}

interface LatchedUpgrade {
  readonly targetVersion: string;
  readonly workerSha256: string;
  readonly staged: LoadedCodexWorker;
}

function hasActiveLatch(worker: CodexWorkerHandle): boolean {
  return worker.hasPendingPrompts() || worker.hasEmptyIdSurfaced() || worker.hasQueuedCommandsOrQuiesce();
}

export function createCodexSwapCoordinator(deps: SwapCoordinatorDeps) {
  let swapInFlight: Promise<Record<string, unknown>> | undefined;
  let latched: LatchedUpgrade | undefined;

  function hold(targetVersion: string, workerSha256: string, staged: LoadedCodexWorker, oldWorker: CodexWorkerHandle): Record<string, unknown> {
    latched?.staged.cleanup();
    latched = { targetVersion, workerSha256, staged };
    deps.log(`live connector swap to ${targetVersion} latched until active hold clears`);
    return { ok: true, version: oldWorker.version, targetVersion, latched: true };
  }

  async function rollbackToPrevious(
    oldLoaded: LoadedCodexWorker,
    handoff: CodexHandoffState,
    failedNew: CodexWorkerHandle | undefined,
    staged: LoadedCodexWorker,
  ): Promise<void> {
    await failedNew?.abortSwap().catch(() => {});
    staged.cleanup();
    const restored = oldLoaded.mod.createCodexWorker(deps.surface, handoff);
    try { await restored.startFromHandoff(); }
    catch (error) { await restored.abortSwap().catch(() => {}); throw error; }
    deps.commitWorker(restored, oldLoaded);
    deps.surface.mcp.setDelegate(restored.mcpDelegate());
    restored.resumeAfterSwap();
  }

  async function executeCutover(targetVersion: string, workerSha256: string, staged: LoadedCodexWorker): Promise<Record<string, unknown>> {
    if (deps.isStopping()) {
      staged.cleanup();
      return { ok: false, error: "Codex host is shutting down" };
    }
    const oldWorker = deps.getWorker();
    const oldLoaded = deps.getLoaded();
    const releaseGate = await deps.surface.mcp.enterCutoverGate();
    let gateReleased = false;
    const openGate = (): void => {
      if (gateReleased) return;
      gateReleased = true;
      releaseGate();
    };
    try {
      if (oldWorker.hasOutstandingCommandWork?.() === true) return hold(targetVersion, workerSha256, staged, oldWorker);
      await oldWorker.beginSwapDrain();
      if (deps.isStopping()) {
        oldWorker.cancelSwapDrain();
        staged.cleanup();
        return { ok: false, error: "Codex host is shutting down" };
      }
      if (hasActiveLatch(oldWorker)) {
        oldWorker.cancelSwapDrain();
        return hold(targetVersion, workerSha256, staged, oldWorker);
      }
      const handoff = await oldWorker.suspendForHandoff();
      let nextWorker: CodexWorkerHandle | undefined;
      try {
        nextWorker = staged.mod.createCodexWorker(deps.surface, handoff);
        await nextWorker.startFromHandoff();
        if (nextWorker.version !== targetVersion || !nextWorker.agent.connected) {
          throw new Error(`candidate worker did not prove version=${targetVersion} connected=true`);
        }
        deps.commitWorker(nextWorker, staged);
        deps.surface.mcp.setDelegate(nextWorker.mcpDelegate());
        openGate();
        oldLoaded.cleanup();
        nextWorker.resumeAfterSwap();
        deps.log(`live connector swap completed: ${oldWorker.version} -> ${nextWorker.version}`);
        return { ok: true, version: nextWorker.version };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        deps.log(`live connector swap to ${targetVersion} failed (${message}); rolling back to ${oldWorker.version}`);
        await rollbackToPrevious(oldLoaded, handoff, nextWorker, staged);
        openGate();
        return { ok: false, error: `live connector swap rolled back: ${message}` };
      }
    } finally {
      openGate();
    }
  }

  async function runSerialized(fn: () => Promise<Record<string, unknown>>): Promise<Record<string, unknown>> {
    while (swapInFlight) await swapInFlight.catch(() => {});
    const task = fn().finally(() => {
      if (swapInFlight !== task) return;
      swapInFlight = undefined;
      queueMicrotask(runLatchedIfClear);
    });
    swapInFlight = task;
    return task;
  }

  function runLatchedIfClear(): void {
    if (!latched || swapInFlight || deps.isStopping() || hasActiveLatch(deps.getWorker())) return;
    const pending = latched;
    latched = undefined;
    void runSerialized(() => executeCutover(pending.targetVersion, pending.workerSha256, pending.staged)).catch((error) => {
      deps.log(`latched connector swap failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  return {
    async handleUpgrade(frame: Record<string, unknown>): Promise<Record<string, unknown>> {
      if (deps.isStopping()) return { ok: false, error: "Codex host is shutting down" };
      return runSerialized(async () => {
        const currentVersion = deps.getWorker().version;
        const req = parseUpgradeRequest(frame, currentVersion);
        const staged = await loadCandidateWorker(deps.anchor, deps.codexHome, {
          currentVersion,
          targetVersion: req.targetVersion,
          workerSha256: req.workerSha256,
        });
        // The latest successfully staged request replaces an older latched one. Otherwise B can
        // install, then A's deferred callback can downgrade B with a digest validated against A's base.
        latched?.staged.cleanup();
        latched = undefined;
        return executeCutover(req.targetVersion, req.workerSha256, staged);
      });
    },
    onLatchCleared(): void {
      runLatchedIfClear();
    },
    cleanup(): void {
      latched?.staged.cleanup();
      latched = undefined;
    },
  };
}
