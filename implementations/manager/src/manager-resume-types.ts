// What a preservation cut records about each agent, and what bringing the agents back takes and answers.
import type { ControlReply, FixedOptions, IssuedBinding, LaunchModes, PersonaEndpoint } from "@cotal-ai/core";

export type ManagerMaintenanceState = "active" | "preserving" | "preserved";

export type ManagerResumeIdentity =
  // lifecycleUid is the agent's ORIGINAL incarnation uid (its durables are keyed by it): the resume
  // must recover it, not mint a fresh one, or a later teardown would orphan the real durables. It is
  // recorded here (from the live ManagedAgent) so recovery is uniform across all three modes.
  | { mode: "open"; id: string; lifecycleUid: string }
  | { mode: "static"; id: string; lifecycleUid: string; credential: { kind: "file"; path: string; sha256: string }; issued?: IssuedBinding }
  | {
      mode: "user";
      owner: string;
      actor: string;
      lifecycleUid: string;
      actorToken: { kind: "file"; path: string; sha256: string };
      sentinelCredential: { kind: "file"; path: string; sha256: string };
      health: { kind: "file"; path: string };
    };

/** A resumed seat's fork provenance: the session it forked, that session's title when it has one,
 *  and the SHA-256 the connector took over the source transcript it read. */
export interface ForkProvenance {
  source: string;
  title?: string;
  transcriptSha256: string;
  /** A carried resume (#1499): the host the transcript came from, and when its bytes were staged. */
  host?: string;
  transferredAt?: string;
}

export interface ManagerResumeAgent {
  space: string;
  name: string;
  /** The display name `set-name` last gave the seat; a relaunch restores it. Absent: `name`. */
  displayName?: string;
  role?: string;
  identity: ManagerResumeIdentity;
  launch: {
    connector: string;
    runtime: string;
    cwd: string;
    source:
      | { kind: "persona"; ref: string; configPath: string; configSha256: string }
      // An inline persona's seat: `ref` is the requested name and `configPath` its lifecycle's snapshot.
      | { kind: "inline"; ref: string; configPath: string; configSha256: string }
      | { kind: "manifest"; runId?: string; requested: string; hash: string; configPath: string; configSha256: string; manifestSha256?: string };
    model?: string;
    variant?: string;
    modes?: LaunchModes;
    /** Kickoff prompt from the persona/manifest launch form; a stale-restart re-submits it. */
    prompt?: string;
    subscribe?: string[];
    allowSubscribe: string[];
    allowPublish?: string[];
    capabilities?: string[];
    endpoints?: PersonaEndpoint[];
    events: boolean;
    eventPayloads?: boolean;
    askPermissions?: true;
    reasoningEvents?: true;
    fixedOptions?: FixedOptions;
    shareTools?: readonly string[];
    /** Original connector fork source, not a captured id for the currently running host session. */
    forkSource?: string;
    /** Where the fork came from, as the seat recorded it once it forked (#1500). */
    resumed?: ForkProvenance;
    /** Exact current host session reported by a continuation-capable connector. */
    sessionId?: string;
    /** The connector's session pointer file on THIS host, when it declares one. Non-secret like
     *  every other reference this document carries: a path, never the session bytes. A preservation
     *  cut captures it so the destination can reopen the same session; without it the checkpoint
     *  carries no pointer and the continuity class is capped below what the connector declares. */
    sessionStatePath?: string;
    /** Values are deliberately not persisted: connector launch options are opaque and may be secrets. */
    unresolvedLaunchOptionKeys?: string[];
  };
  /** Host-local files that must survive the maintenance cut, including `.cotal/run` artifacts. */
  dependencies: string[];
  spawner: string;
  /** User-auth ledger delegation parent; distinct from manager process-ownership spawner. */
  authorityParent?: string;
  startedAt: string;
  /** The CHAT stream frontier at the preservation cut (issue #545): the resumed launch carries it
   *  as the seat's backfill floor so its boot backfill reads only what came after this incarnation
   *  had already consumed, instead of replaying the whole retained window. Absent when the manager
   *  held no local space authority to read the frontier at the cut (a remote-authority manager). */
  backfillFloor?: number;
}

/** A crash restart of a supervised seat (#4094): its policy, the deaths counted against it including
 *  this one, and the roster timestamp a new heartbeat must pass to count as its readiness. */
export interface SupervisedRestart {
  policy: { restarts: number; windowMs: number };
  crashes: number[];
  joinedAfter: number;
}

export interface ManagerResumeInventory {
  version: "cotal-manager-resume/v2" | "cotal-manager-resume/v3";
  space: string;
  createdAt: string;
  /** Only the v3 transfer reader accepts an agent ID. A parsed ID is not a verified link. */
  agents: Array<ManagerResumeAgent & { agentUid?: string }>;
}

export interface ManagerPreserveFailure {
  name: string;
  id: string;
  error: string;
}

export interface ManagerPreserveResult {
  ok: boolean;
  attemptId: string;
  state: Exclude<ManagerMaintenanceState, "active">;
  inventory: ManagerResumeInventory;
  failures: ManagerPreserveFailure[];
}

export interface ManagerPreservationPlan {
  ok: boolean;
  attemptId: string;
  state: "prepared" | "preserved";
  inventory: ManagerResumeInventory;
  failures: ManagerPreserveFailure[];
}

export interface ManagerPreserveOptions {
  attemptId: string;
  /** Must verify the coordinator's locked attempt and durably fsync the inventory before resolving. */
  persistInventory(inventory: ManagerResumeInventory): Promise<void>;
}

export interface ManagerResumeResult {
  ok: boolean;
  agents: Array<{ name: string; reply: ControlReply }>;
  error?: string;
}
