import type { AgentConfig, HookEvent, MeshAgent, QuiesceReply, SleepCheckReply, ToolResult } from "@cotal-ai/connector-core";
import type { ClaudeNegotiatedCapabilities } from "./seat-guards.js";
import type { ClaudeBackground } from "./session-gate.js";

export interface ClaudeHandoffState {
  readonly agent: unknown;
  readonly session: { id: string; transcript: string } | undefined;
  /** The session the last hook event named. A worker from before the field hands none over. */
  readonly seen?: string;
  readonly turnOpen: boolean;
  /** Absent from an earlier worker. */
  readonly background?: ClaudeBackground;
  /** Absent from an earlier worker. */
  readonly unused?: boolean;
  readonly lastDelivery: { count: number; event: string } | undefined;
  readonly negotiated: ClaudeNegotiatedCapabilities;
}

export interface ClaudeSupervisorSurface {
  readonly workerId: number;
  readonly env: NodeJS.ProcessEnv;
  readonly config: AgentConfig;
  readonly negotiated: ClaudeNegotiatedCapabilities;
  readonly claudePid: number | undefined;
  bindPermission(onResolve: (output: Record<string, unknown>) => void): { write(output: Record<string, unknown>): boolean; release(): void };
  notifyChannel(params: { content: string; meta: Record<string, string> | { kind: string } }): Promise<void>;
  warn(msg: string): void;
  onLatchCleared(): void;
  /** The mesh refused this session's start for good, so the session ends. */
  startRefused(error: unknown): void;
}

export interface ClaudeWorkerHandle {
  readonly version: string;
  readonly capabilities: ClaudeNegotiatedCapabilities;
  readonly agent: MeshAgent;
  /** Non-secret idle-wake diagnostics for local status and launch proof. */
  wakeStatus(): { connectorVersion: string; channelActive: boolean; commandReaderAttached: boolean; commandReaderAwaiting: boolean; claudeVersion?: string; commandReaderReason?: string };
  start(): Promise<void>;
  startFromHandoff(): Promise<void>;
  callTool(name: string, args: Record<string, unknown>): Promise<ToolResult>;
  handleHook(ev: HookEvent, ctx: { signal: AbortSignal }): Promise<Record<string, unknown>>;
  onHookReply(ev: HookEvent, delivered: boolean, handoff: boolean): void;
  session(): string | undefined;
  confirmedSession?(): string | undefined;
  savedChat?(directory: unknown): { sessionId: string; store: string } | undefined;
  quiesce(): QuiesceReply;
  /** What `quiesce` would answer now, without pausing the seat. An earlier worker has no such answer. */
  sleepCheck?(): SleepCheckReply;
  /** Validate and refuse a fork request without starting a transcript read. */
  onQuiescedForkSource?(frame: Record<string, unknown>): Record<string, unknown>;
  onForkSource?(frame: Record<string, unknown>, signal: AbortSignal): Promise<Record<string, unknown>>;
  setChannelActive(active: boolean): boolean;
  hasActiveLatch(): boolean;
  beginSwapDrain(): Promise<void>;
  cancelSwapDrain(): void;
  suspendForHandoff(): Promise<ClaudeHandoffState>;
  abortSwap(): Promise<void>;
  close(): Promise<void>;
}

export interface ClaudeWorkerModule {
  readonly WORKER_API_VERSION: number;
  connectorVersion(): string;
  createClaudeWorker(surface: ClaudeSupervisorSurface, handoff?: ClaudeHandoffState): ClaudeWorkerHandle;
}
