import type { SecretStore } from "@cotal-ai/core";
import { DEFAULT_MANAGER_MAX_AGENTS, MAX_MANAGER_MAX_AGENTS, validManagerMaxAgents, type SeatCap } from "@cotal-ai/workspace";
import type { ManagerOptions } from "./manager.js";

export function normalizeManagerMaxAgents(value = DEFAULT_MANAGER_MAX_AGENTS): number {
  if (validManagerMaxAgents(value)) return value;
  throw new Error(`maxAgents must be a whole number from 1 to ${MAX_MANAGER_MAX_AGENTS}`);
}

/** What the Manager knows about itself from construction: its identity, its operator settings and its
 *  timing. The Manager builds one and hands every part the same object, read-only. The launch
 *  path can add a warning if it cannot save the slot limit after start. The three timings (readinessTimeoutMs,
 *  staticReconcileRetryDelaysMs, goalAcceptanceRetentionMs) are writable so a test can shorten them
 *  through the Manager's own reference, and a test may overwrite another member through a cast; a
 *  part reads every member at use, so an overwritten value is current. */
export interface ManagerConfig {
  readonly space: string;
  readonly servers: string | undefined;
  /** The broker ws listener port (loopback) `cotal up` allocated, for the console session
   *  client's wsUrl. Undefined ⇒ no console session client (POST /session 503s). */
  readonly wsPort?: number;
  readonly name: string;
  readonly workspaceRoot: string;
  readonly eventsRequired: boolean;
  readonly eventPayloadsWithheld: boolean;
  /** The global live-session ceiling in force. A settings write publishes here once it is saved. */
  maxSessions: number;
  /** The ceiling this start named (see {@link ManagerOptions.maxSessions}), which a saved change keeps beside it. */
  readonly startMaxSessions?: number;
  /** Shared with live admission and status; settings writes publish only after persistence. */
  maxAgents: number;
  maxAgentsWarning?: string;
  /** The names whose agents this Manager starts by itself once the name is free, each with its owner. */
  waitingStarts?: ReadonlyMap<string, string | undefined>;
  readonly maxAgentsReady?: () => boolean;
  /** The operator-set per-owner seat ceiling (see {@link ManagerOptions.seatCap}). A settings write publishes here once it is saved. */
  seatCap: SeatCap;
  /** The ONE secret store for every kind this manager touches (daemon-cred remint + agent kinds).
   *  See {@link ManagerOptions.secretStore}. */
  readonly secrets: SecretStore;
  readonly expectedConnectorGeneration: string;
  readonly machineSetupCommand?: string;
  readonly readAgentApps?: ManagerOptions["readAgentApps"];
  readonly manageAgentApp?: ManagerOptions["manageAgentApp"];
  readonly execution: "runtime" | "none";
  /** Hosted pooled control, recorded so a later seat cannot add a custodial runtime the constructor
   *  already refused for the manager's own. */
  readonly pooled: boolean;
  readonly endpointServeExecutorExpiresInSeconds?: number;
  /** This manager process's own incarnation uid (SPEC 13.1; minted once per supervisor process,
   *  never reused across restarts) — the endpoint's presence key AND the `managerInstance` audit
   *  coordinate every static activation records. */
  readonly managerLifecycleUid: string;
  /** The hosting authority this manager was built with; absent for a self-hosted manager. */
  readonly remoteAuthority?: NonNullable<ManagerOptions["remoteAuthority"]>;
  readonly liveManagerAuthority?: ManagerOptions["liveManagerAuthority"];
  readonly onServiceIdentity?: ManagerOptions["onServiceIdentity"];
  /** Process start, for the served `status` uptime. */
  readonly startedAtMs: number;
  readonly shutdownReadiness: AbortController;
  readonly resumeAttemptId?: string;
  readonly preserveStopTimeoutMs: number;
  readonly sleepStopTimeoutMs?: number;
  readonly sleepMaxDurationMs: number;
  /** Readiness-race backstop: the READINESS_TIMEOUT_MS constant, writable so a test can
   *  shorten it (the join/exit signals are event-driven; only the backstop is timed). Production
   *  leaves it at the constant. */
  readinessTimeoutMs: number;
  /** Held here so broker-owning smokes can compress the schedule without changing production
   *  semantics. It is never a fence expiry: the durable non-retired row stays authoritative. */
  staticReconcileRetryDelaysMs: readonly number[];
  /** How long a terminal goal's acceptance stays in the Manager's goal acceptances: the retry window
   *  its turn twin keeps a settled answer for. Writable so a test can shorten it. */
  goalAcceptanceRetentionMs: number;
}
