/**
 * Resident supervisor guards for live Claude Code worker swaps.
 *
 * Enforces:
 * - PermissionRequest binding by strict equality (`openPermissions.get(id)?.workerId === writerId === activeWorkerId`),
 *   failing closed (`{}`) on worker retirement/death and dropping late answers for unknown/foreign request ids.
 * - Hook reply fencing so replies from retired workers are discarded rather than delivered.
 * - Strict equality for negotiated `claude/channel` capability across swaps with zero renegotiation.
 */

export interface ClaudeNegotiatedCapabilities {
  readonly claudeChannel: boolean;
}

export interface BoundPermissionExchange {
  write(output: Record<string, unknown>): boolean;
  release(): void;
  output(): Record<string, unknown> | undefined;
}

interface OpenPermission {
  readonly workerId: number;
  resolved: boolean;
  result?: Record<string, unknown>;
  readonly onResolve?: (output: Record<string, unknown>) => void;
}

export interface ClaudeSupervisorGuards {
  activateWorker(workerId: number): void;
  activeWorkerId(): number | undefined;
  retireWorker(workerId: number): void;
  openPermissionCount(): number;
  bindPermission(workerId: number, requestId: string, onResolve?: (output: Record<string, unknown>) => void): BoundPermissionExchange;
  answerPermission(writerWorkerId: number, requestId: string, output: Record<string, unknown>): boolean;
  deliverHookReply(workerId: number, reply: Record<string, unknown>): Record<string, unknown> | undefined;
}

/** Verify candidate worker capabilities match the immutable negotiated set by exact key and value equality. */
export function assertCapabilityEquality(expected: ClaudeNegotiatedCapabilities, actual: unknown): void {
  if (!actual || typeof actual !== "object" || Array.isArray(actual)) {
    throw new Error("candidate worker did not declare a valid capability object");
  }
  const rec = actual as Record<string, unknown>;
  const keys = Object.keys(rec);
  if (keys.length !== 1 || keys[0] !== "claudeChannel" || rec.claudeChannel !== expected.claudeChannel) {
    throw new Error(`candidate worker capability mismatch (expected claudeChannel=${expected.claudeChannel})`);
  }
}

export function createClaudeSupervisorGuards(): ClaudeSupervisorGuards {
  let active: number | undefined;
  const retired = new Set<number>();
  const openPermissions = new Map<string, OpenPermission>();

  const settle = (requestId: string, entry: OpenPermission, output: Record<string, unknown>): void => {
    if (entry.resolved) return;
    entry.resolved = true;
    entry.result = output;
    openPermissions.delete(requestId);
    entry.onResolve?.(output);
  };

  const answerPermission = (writerWorkerId: number, requestId: string, output: Record<string, unknown>): boolean => {
    const entry = openPermissions.get(requestId);
    if (!entry || entry.resolved) return false;
    // Strict equality across all three identities: open hold owner, writer, and active worker.
    if (entry.workerId !== writerWorkerId || writerWorkerId !== active || retired.has(writerWorkerId)) {
      return false;
    }
    settle(requestId, entry, output);
    return true;
  };

  return {
    activateWorker(workerId: number): void {
      if (retired.has(workerId)) throw new Error(`cannot activate retired worker ${workerId}`);
      active = workerId;
    },
    activeWorkerId: () => active,
    retireWorker(workerId: number): void {
      retired.add(workerId);
      if (active === workerId) active = undefined;
      for (const [requestId, entry] of [...openPermissions.entries()]) {
        if (entry.workerId === workerId) {
          // Fail closed: leave unanswered for Claude's terminal dialog, never auto-approve.
          settle(requestId, entry, {});
        }
      }
    },
    openPermissionCount: () => openPermissions.size,
    bindPermission(workerId: number, requestId: string, onResolve?: (output: Record<string, unknown>) => void): BoundPermissionExchange {
      const entry: OpenPermission = { workerId, resolved: false, onResolve };
      if (workerId !== active || retired.has(workerId)) {
        entry.resolved = true;
        entry.result = {};
        onResolve?.({});
        return {
          write: () => false,
          release: () => {},
          output: () => entry.result,
        };
      }
      openPermissions.set(requestId, entry);
      return {
        write: (output: Record<string, unknown>) => answerPermission(workerId, requestId, output),
        release: () => {
          if (!entry.resolved && openPermissions.get(requestId) === entry) {
            entry.resolved = true;
            openPermissions.delete(requestId);
          }
        },
        output: () => entry.result,
      };
    },
    answerPermission,
    deliverHookReply(workerId: number, reply: Record<string, unknown>): Record<string, unknown> | undefined {
      if (workerId !== active || retired.has(workerId)) return undefined;
      return reply;
    },
  };
}
