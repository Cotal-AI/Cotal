import type { AgentConfig, ControlServerOpts, MeshAgent } from "@cotal-ai/connector-core";
import type { AppServerDriver, ServerRequest } from "./app-server.js";
import type { DelegatedCotalMcpEndpoint, McpToolDelegate } from "./mcp.js";
import type { SentRunReport } from "./sent-runs.js";

/** Complete serializable bookkeeping handed from an outgoing worker to its replacement. */
export interface CodexHandoffState {
  readonly agent: unknown;
  readonly turnLoop: {
    readonly awaitingTurnEnd: boolean;
    readonly surfaced: string[];
    readonly briefed: boolean;
    readonly pendingPullHint: string | undefined;
    readonly boundaryGen: number;
    readonly errorRetryMs: number;
    readonly failedTurns: Array<[string, number]>;
    /** Absent from a worker that did not keep it. */
    readonly given?: string[];
  };
  readonly events: {
    readonly eventsThread: string | undefined;
    readonly rollout: string | undefined;
    readonly streaming: string[];
    readonly unjournaled: string[];
  };
  readonly sentRuns: {
    readonly turns: Array<[string, { id: string; at: number }]>;
    readonly runs: Array<[string, { run: SentRunReport; at: number }]>;
  };
  readonly threadId: string | undefined;
}

/** Resident supervisor surface exposed to the dynamically loaded Codex host worker. */
export interface CodexSupervisorSurface {
  readonly config: AgentConfig;
  readonly persona: string | undefined;
  readonly codexHome: string;
  readonly checkpoint: string | undefined;
  readonly codexBin: string | undefined;
  readonly baseOverrides: readonly (readonly [string, string])[];
  readonly launchPrompt: string | undefined;
  readonly driver: AppServerDriver;
  readonly tui: { readonly attached: boolean; start(): void; stop(): void; detach(): Promise<boolean> };
  readonly mcp: DelegatedCotalMcpEndpoint;
  writeLogLine(line: string): void;
  log(msg: string): void;
  feed(line: string): void;
  isStopping(): boolean;
  isReady(): boolean;
  isPermissionRecoveryHeld?(): boolean;
  watchPermissionRecoveryHeld?(listener: (held: boolean) => void): () => void;
  setReady(value: boolean): void;
  getCheckpointedThread(): string | undefined;
  setCheckpointedThread(threadId: string | undefined): void;
  getEstablishedThread(): string | undefined;
  setEstablishedThread(threadId: string | undefined): void;
  getExactTargetThread(): string | undefined;
  getForkedThread(): string | undefined;
  onLatchCleared(): void;
  die(reason: string): Promise<never>;
  requestShutdown(code?: number): Promise<void>;
}

/** Control callbacks delegated from the resident control server to the active worker. */
export type CodexWorkerControlOps = Pick<ControlServerOpts, "onSession" | "sessionConfirmed" | "onSleepCheck" | "onQuiesce" | "onUnquiesce" | "onForkSource">;

/** Active Codex host worker instance owned by the resident supervisor. */
export interface CodexWorkerHandle {
  readonly version: string;
  readonly agent: MeshAgent;
  readonly quiesced: boolean;
  holdRequest(request: ServerRequest): boolean;
  isTuiReady(): boolean;
  boundThread(): string | undefined;
  controlOpts(): CodexWorkerControlOps;
  mcpDelegate(): McpToolDelegate;
  comeOnline(threadId: string, gen: number): Promise<void>;
  publishIdle(): Promise<void>;
  startInitialDrive(prompt?: string): Promise<void>;
  onAppServerClosed(code: number): void;
  onAppServerRestarted(threadId: string, gen: number): Promise<void>;
  hasPendingPrompts(): boolean;
  hasEmptyIdSurfaced(): boolean;
  hasOutstandingCommandWork(): boolean;
  hasQueuedCommandsOrQuiesce(): boolean;
  beginSwapDrain(): Promise<void>;
  cancelSwapDrain(): void;
  suspendForHandoff(): Promise<CodexHandoffState>;
  startFromHandoff(): Promise<void>;
  resumeAfterSwap(): void;
  abortSwap(): Promise<void>;
  shutdownDrain(): Promise<void>;
  stopAgent(): Promise<void>;
  detachDriver(): void;
}

/** Module contract exported by `dist/host-worker.js` (and `src/host-worker.ts`). */
export interface CodexWorkerModule {
  readonly WORKER_API_VERSION: number;
  connectorVersion(): string;
  createCodexWorker(surface: CodexSupervisorSurface, handoff?: CodexHandoffState): CodexWorkerHandle;
}
