import type { ExecutionConnector } from "./execution-connector.js";
import type { ManagerResumeAgent } from "./manager.js";
import { recoverLegacyClaudeSession } from "./legacy-claude-recovery.js";
import { recoverLegacyCodexSession } from "./legacy-codex-recovery.js";
import { recoverLegacyOpenCodeSession } from "./legacy-opencode-recovery.js";

/** Closed cause reported when pre-continuation session recovery establishes no single session binding. */
export type NoBindingCause = "none-found" | "more-than-one" | "check-failed";

/** Decision-neutral result of pre-continuation legacy session recovery. Callers log only `kind` and `cause`. */
export type LegacySessionRecoveryResult =
  | { kind: "bound"; sessionId: string }
  | { kind: "no-binding"; cause: NoBindingCause; disposition?: "held" };

/** Result returned by {@link SessionRecovery.retainedSessionId}. */
export type RetainedSessionResult =
  | LegacySessionRecoveryResult
  | { kind: "not-applicable" };

/** Required context passed to pre-continuation recovery. */
export interface LegacyRecoveryContext {
  /** Whether source preservation proved the prior agent process exited (from `commitPreservation`'s `awaitHandleExit`). */
  readonly exitProved: boolean;
  /** Harness executable already resolved for this resume by `HarnessResolution.launchHarness` (`preserved-resume.ts:995`). */
  readonly resolvedBinary?: string;
}

/** Input passed to a connector-specific pre-continuation session recoverer. */
export interface LegacyRecoveryInput {
  workspaceRoot: string;
  entry: ManagerResumeAgent;
  connector: ExecutionConnector;
  context: LegacyRecoveryContext;
}

/** Connector-specific pre-continuation session recoverer registered in {@link PRE_CONTINUATION_RECOVERERS}. */
export type PreContinuationRecoverer = (
  input: LegacyRecoveryInput,
) => Promise<LegacySessionRecoveryResult> | LegacySessionRecoveryResult;

const PRE_CONTINUATION_RECOVERERS: ReadonlyMap<string, PreContinuationRecoverer> = new Map<string, PreContinuationRecoverer>([
  ["claude", recoverLegacyClaudeSession],
  ["codex", recoverLegacyCodexSession],
  ["opencode", recoverLegacyOpenCodeSession],
]);

/** Format a recovery outcome for logs and errors using closed kind and cause words only, never a session id. */
export function formatRecoveryOutcome(result: RetainedSessionResult): string {
  if (result.kind === "bound") return "kind=bound";
  if (result.kind === "not-applicable") return "kind=not-applicable";
  return result.disposition
    ? `kind=no-binding cause=${result.cause} disposition=${result.disposition}`
    : `kind=no-binding cause=${result.cause}`;
}

/** Dispatch pre-continuation session recovery for a connector when a recoverer is registered. */
export function recoverPreContinuationSession(
  input: LegacyRecoveryInput,
): Promise<LegacySessionRecoveryResult> | undefined {
  const recoverer = PRE_CONTINUATION_RECOVERERS.get(input.connector.name);
  if (!recoverer) return undefined;
  return Promise.resolve(recoverer(input));
}
