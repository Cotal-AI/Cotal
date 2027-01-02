/**
 * The closed, versioned wire contract of the local daemon endpoint: one JSON object per line.
 *
 * A request names `{ v, id, op }` plus exactly the fields its op declares. Any other key, any other
 * version, an unknown op, a field of the wrong shape, a line that is not a JSON object, or a line
 * over {@link MAX_LINE_BYTES} is refused before any effect, with a typed error. Responses echo the
 * request id when one could be read. A `space-intent` that takes a turn-on back names it by its id, so
 * another turn-on of that space is refused under the same id for ten minutes. An oversized line closes the connection after its refusal,
 * including an incomplete tail after earlier valid requests. The limit includes the newline.
 *
 * Sign-in and status streams: `login-start` answers with one `login-prompt` event, then one
 * `login-result` event, both tagged with the request id and the attempt id. `status-watch` answers
 * with one `status` event immediately and pushes another whenever the watched daemon status changes,
 * until the connection closes. No frame carries a session, token, JWT or device code; the
 * verification URL and user code are the only IdP values the requester sees, because a person must
 * type them.
 */
import { computerName } from "./name-validation.js";
import type { AccountComputerStatus } from "./account-state.js";
import type { DaemonLogoutCoordinator } from "@cotal-ai/auth";
import { normalizeIdpUrl } from "@cotal-ai/auth/provider";
import type { ComputerRecordOutcome, UnconfirmedConversation } from "@cotal-ai/workspace";
import { DAEMON_PROTOCOL_VERSION, MAX_LINE_BYTES } from "./endpoint.js";
import type { AgentAppRequest, AgentAppResult } from "./desktop-agent-apps.js";
import type { ManagerStartFailureCode } from "./manager-start-failure.js";
import type { ManagerStartStep } from "./manager-start-progress.js";
import { isFileAccessTargets, type FileAccessResult, type FileAccessTarget } from "./logout-entry-permissions.js";
import { signOutTargets } from "./agent-app-sign-out.js";
import { parseHostedAccountRequest, type AppAccountAnswer, type HostedAccountRequest } from "./remote-agent-app-account-contract.js";
import { parseHostedAppRequest, type AppManagementAnswer, type HostedAppRequest } from "./remote-agent-app-contract.js";
import type { AppOperationCaller } from "./remote-agent-app-journal.js";

const DAEMON_OPS = ["agent-app-manage", "agent-app-account", "agent-app-versions", "agent-apps", "agent-app-install", "agent-app-update", "agent-app-remove", "agent-app-sign-in", "agent-app-sign-in-cancel", "agent-app-sign-out", "agent-app-setup", "update-settings", "update-check", "name", "daemon-stop", "daemon-retain-stop", "restore-lifetime", "service-hold-admission", "space-recover", "space-intent", "agent-stop", "agent-terminal", "status", "status-watch", "spaces", "manager-start", "manager-status", "manager-repair-cleanup", "managers-stop", "managers-prepare-restart", "managers-abort-restart", "connectors-repair", "login-start", "login-cancel", "logout-review", "logout-repair", "logout", "connect-check", "register", "register-again", "service-connect", "service-disconnect", "service-disconnect-review", "service-status", "daemon-handoff", "ack"] as const;

export const DAEMON_MANAGER_START_READ_TIMEOUT_MS = 730_000;
/** How long after a final frame the requester has to acknowledge it before the outcome counts as unacknowledged. */
export const DAEMON_ACK_WINDOW_MS = 5_000;
type DaemonOp = (typeof DAEMON_OPS)[number];

/** The prefix of a hosted Manager's `reason` when its connector setup failed. Repair matches it. */
export const CONNECTOR_SETUP_REFUSAL = "hosted connector reconciliation failed";

/** The fields each op takes besides `v`, `id` and `op`. Required ones must be present. */
const OP_FIELDS: Record<DaemonOp, { readonly required: readonly string[]; readonly optional: readonly string[] }> = {
  "agent-app-manage": { required: ["caller", "request"], optional: [] },
  "agent-app-account": { required: ["caller", "request"], optional: [] },
  "agent-app-versions": { required: ["space", "instanceId", "pid"], optional: [] },
  "agent-apps": { required: ["appVersion"], optional: ["refresh"] },
  "agent-app-install": { required: ["appVersion", "name"], optional: [] },
  "agent-app-update": { required: ["appVersion", "name"], optional: [] },
  "agent-app-remove": { required: ["appVersion", "name"], optional: [] },
  "agent-app-sign-in": { required: ["appVersion", "name"], optional: ["elsewhere"] },
  "agent-app-sign-out": { required: ["appVersion", "name"], optional: ["check", "stop"] },
  "agent-app-sign-in-cancel": { required: ["appVersion", "attempt"], optional: [] },
  "agent-app-setup": { required: ["appVersion", "name"], optional: ["space"] },
  "update-settings": { required: [], optional: ["auto", "notify"] },
  "update-check": { required: [], optional: [] },
  "daemon-stop": { required: [], optional: ["commit"] },
  "daemon-retain-stop": { required: [], optional: ["commit", "holdChanges"] },
  "service-hold-admission": { required: [], optional: [] },
  "restore-lifetime": { required: [], optional: [] },
  "space-recover": { required: ["space", "candidate", "holder"], optional: [] },
  "space-intent": { required: ["space", "enabled"], optional: ["undoes"] },
  "agent-stop": { required: ["space", "lifecycleUid"], optional: [] },
  "agent-terminal": { required: ["space", "lifecycleUid"], optional: [] },
  name: { required: [], optional: ["name"] },
  status: { required: [], optional: [] },
  "status-watch": { required: [], optional: [] },
  "manager-start": { required: ["space"], optional: [] },
  "manager-status": { required: ["space"], optional: ["afterRemoval"] },
  "manager-repair-cleanup": { required: ["space"], optional: ["withdrawnOnly"] },
  "managers-stop": { required: [], optional: [] },
  "managers-prepare-restart": { required: [], optional: ["checkWorkflowsOnly", "holdWorkflowsOnly", "checkHostedHandoff"] },
  "managers-abort-restart": { required: [], optional: [] },
  "connectors-repair": { required: [], optional: ["spaces"] },
  spaces: { required: [], optional: ["refresh"] },
  "login-start": { required: ["idp"], optional: ["clientId", "discoveryPins"] },
  "logout-review": { required: ["idp"], optional: ["local", "localOnly"] },
  "logout-repair": { required: ["idp", "targets"], optional: [] },
  logout: { required: ["idp"], optional: ["local", "stopAgents", "fixPermissions", "localOnly", "finishHere", "cleanupProgress", "reviewed", "deleteDamagedSession"] },
  "login-cancel": { required: ["attempt"], optional: [] },
  "connect-check": { required: ["space"], optional: ["hosting"] },
  register: { required: ["space"], optional: ["repair"] },
  "register-again": { required: ["space"], optional: [] },
  "service-connect": { required: ["space"], optional: [] },
  "service-disconnect": { required: ["space"], optional: ["reviewed", "provider"] },
  "service-disconnect-review": { required: ["space"], optional: [] },
  "service-status": { required: ["space"], optional: [] },
  "daemon-handoff": { required: [], optional: [] },
  ack: { required: ["of"], optional: [] },
};

/** Whether each op may ask to acknowledge its final result. Every op is named, so a new op is a choice its writer makes. */
const TAKES_ACK: Record<DaemonOp, boolean> = {
  "agent-app-manage": false, "agent-app-account": false,
  "agent-app-versions": false, "agent-apps": false, "agent-app-install": true, "agent-app-update": true, "agent-app-remove": true, "agent-app-sign-in": true, "agent-app-sign-in-cancel": false, "agent-app-setup": true, "update-settings": true, "update-check": true, name: true,
  "daemon-stop": false, "daemon-retain-stop": false, "restore-lifetime": false, "service-hold-admission": false, "space-recover": true, "space-intent": true,
  "agent-app-sign-out": true,
  "agent-stop": true, "agent-terminal": false, status: false, "status-watch": false, spaces: false, "manager-start": true,
  "manager-status": false, "manager-repair-cleanup": true, "managers-stop": true, "managers-prepare-restart": true,
  "managers-abort-restart": true, "connectors-repair": true, "login-start": true, "login-cancel": false, "logout-review": false, "logout-repair": false, logout: true,
  "connect-check": false, register: true, "register-again": true, "service-connect": true, "service-disconnect": true,
  "service-status": false, "daemon-handoff": false, ack: false,
  "service-disconnect-review": false,
};

export type LogoutChange =
  | { readonly kind: "local-login"; readonly idp: string; readonly cleared: true }
  | { readonly kind: "idp-session"; readonly idp: string; readonly revoked: true };

export interface LogoutRunningAgent {
  readonly space: string;
  readonly name: string;
  readonly application: string;
}

export type LogoutResult =
  | { readonly kind: "logout"; readonly damagedSession: "deleted" | "readable"; readonly serverRevoked: false }
  | { readonly kind: "logout"; readonly localLogin: "absent"; readonly serverRevoked: null; readonly disconnectedSpaces?: readonly string[]; readonly skippedServices?: readonly string[] }
  | { readonly kind: "logout"; readonly serverRevoked: boolean; readonly localLoginCleared: boolean; readonly removedRegistrations: readonly string[]; readonly skippedServices: readonly string[]; readonly disconnectedSpaces?: readonly string[]; readonly unconfirmedSpaces?: readonly string[]; readonly unconfirmedConversations?: readonly UnconfirmedConversation[]; readonly conversationCheck?: "unavailable"; readonly computerRecord?: ComputerRecordOutcome };

export type AgentRowRequest = { readonly space: string; readonly lifecycleUid: string } & (
  { readonly op: "agent-stop" } | { readonly op: "agent-terminal" }
);
export const isAgentLifecycleUid = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
export const validSignInDeletion = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

export type LogoutReview = NonNullable<Awaited<ReturnType<DaemonLogoutCoordinator["review"]>>>;
export type ReviewedLogout = NonNullable<Parameters<DaemonLogoutCoordinator["logout"]>[0]["reviewed"]>;
export type LogoutMode = LogoutReview["mode"];

export type ServiceDisconnectAgent = { id: string; name: string; application: string };
export type ServiceDisconnectReview = { kind: "service-disconnect-review"; space: string; agents: ServiceDisconnectAgent[] | null; custody?: string };
export type ReviewedServiceDisconnect = { agents: string[] | null; custody?: string };
export const DISCONNECT_REVIEW_UNREADABLE = "Cotal couldn't read which agents stop. Nothing was stopped or removed.";
export const DISCONNECT_REVIEW_OLD_SERVICE = "Restart the background service before removing this space. Nothing was stopped or removed.";

export const LOGOUT_REVIEW_CHANGED = "Review which agents will stop before you sign out. Nothing was stopped or signed out.";
export const LOGOUT_REVIEW_MISSING = "This version of Cotal can't show what signing out stops. Update Cotal, then sign out again. Nothing was stopped or signed out.";

function exactObject(value: unknown, keys: string[]): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

export function isReviewedServiceDisconnect(value: unknown): value is ReviewedServiceDisconnect {
  if (!exactObject(value, ["agents"]) && !exactObject(value, ["agents", "custody"])) return false;
  return (!Object.hasOwn(value, "custody") || isDisconnectCustody(value.custody))
    && (value.agents === null || (Array.isArray(value.agents) && value.agents.every(isAgentLifecycleUid) && new Set(value.agents).size === value.agents.length));
}

const isDisconnectCustody = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);

/** The review of one space, or nothing when any part of it is missing or wrong. Only `agents: null` says that the list
 *  could not be read; a reply without `agents` says nothing at all. */
export function readServiceDisconnectReview(value: unknown, space: string): ServiceDisconnectReview | undefined {
  if (!value || typeof value !== "object" || !("agents" in value)) return undefined;
  const review = value as { kind?: unknown; space?: unknown; agents: unknown; custody?: unknown };
  if (review.kind !== "service-disconnect-review" || review.space !== space) return undefined;
  if (review.custody !== undefined && !isDisconnectCustody(review.custody)) return undefined;
  const custody = review.custody === undefined ? {} : { custody: review.custody };
  if (review.agents === null) return { kind: "service-disconnect-review", space, agents: null, ...custody };
  if (!Array.isArray(review.agents)) return undefined;
  const agents: ServiceDisconnectAgent[] = [];
  for (const row of review.agents as unknown[]) {
    const { id, name, application } = (row ?? {}) as Record<string, unknown>;
    if (!isAgentLifecycleUid(id) || typeof name !== "string" || typeof application !== "string" || agents.some(agent => agent.id === id)) return undefined;
    agents.push({ id, name, application });
  }
  return { kind: "service-disconnect-review", space, agents, ...custody };
}

export function isReviewedLogout(value: unknown): value is ReviewedLogout {
  if (!exactObject(value, ["idp", "mode", "account", "spaces"]) || typeof value.idp !== "string") return false;
  try { if (normalizeIdpUrl(value.idp) !== value.idp) return false; } catch { return false; }
  if (value.mode !== "ordinary" && value.mode !== "local" && value.mode !== "local-only") return false;
  const { account, spaces } = value;
  if (exactObject(account, ["kind", "owner"])) {
    if (account.kind !== "signed-in" || typeof account.owner !== "string" || !/^[a-f0-9]{64}$/.test(account.owner)) return false;
  } else if (!exactObject(account, ["kind"]) || account.kind !== "absent") return false;
  if (!Array.isArray(spaces)) return false;
  const seen = new Set<string>();
  for (const row of spaces) {
    if (!exactObject(row, ["space", "agents"]) || !isDaemonSpaceName(row.space) || seen.has(row.space)) return false;
    seen.add(row.space);
    if (row.agents !== null && (!Array.isArray(row.agents) || !row.agents.every(isAgentLifecycleUid) || new Set(row.agents).size !== row.agents.length)) return false;
  }
  return true;
}

export type DaemonRequest =
  | { readonly v: typeof DAEMON_PROTOCOL_VERSION; readonly id: string; readonly op: "agent-app-manage"; readonly caller: AppOperationCaller; readonly request: HostedAppRequest }
  | { readonly v: typeof DAEMON_PROTOCOL_VERSION; readonly id: string; readonly op: "agent-app-account"; readonly caller: AppOperationCaller; readonly request: HostedAccountRequest }
  | { readonly v: typeof DAEMON_PROTOCOL_VERSION; readonly id: string; readonly op: "agent-app-versions"; readonly space: string; readonly instanceId: string; readonly pid: number }
  | { readonly v: typeof DAEMON_PROTOCOL_VERSION; readonly id: string; readonly op: "agent-app-sign-in-cancel"; readonly appVersion: string; readonly attempt: string }
  | ({ readonly v: typeof DAEMON_PROTOCOL_VERSION; readonly id: string; readonly appVersion: string } & AgentAppRequest)
  | ({ readonly v: typeof DAEMON_PROTOCOL_VERSION; readonly id: string } & AgentRowRequest)
  | { readonly v: typeof DAEMON_PROTOCOL_VERSION; readonly id: string; readonly op: "logout-review"; readonly idp: string; readonly local?: boolean; readonly localOnly?: boolean }
  | { readonly v: typeof DAEMON_PROTOCOL_VERSION; readonly id: string; readonly op: "logout-repair"; readonly idp: string; readonly targets: readonly FileAccessTarget[] }
  | { readonly v: typeof DAEMON_PROTOCOL_VERSION; readonly id: string; readonly op: "logout"; readonly idp: string; readonly local?: boolean; readonly stopAgents?: boolean; readonly fixPermissions?: boolean; readonly localOnly?: boolean; readonly finishHere?: true; readonly cleanupProgress?: true; readonly reviewed?: ReviewedLogout; readonly deleteDamagedSession?: string }
  | { readonly v: typeof DAEMON_PROTOCOL_VERSION; readonly id: string; readonly op: "update-settings"; readonly auto?: boolean; readonly notify?: boolean }
  | { readonly v: typeof DAEMON_PROTOCOL_VERSION; readonly id: string; readonly op: "update-check" }
  | { readonly v: typeof DAEMON_PROTOCOL_VERSION; readonly id: string; readonly op: "name"; readonly name?: string }
  | { readonly v: typeof DAEMON_PROTOCOL_VERSION; readonly id: string; readonly op: "daemon-stop"; readonly commit?: boolean }
  | { readonly v: typeof DAEMON_PROTOCOL_VERSION; readonly id: string; readonly op: "daemon-retain-stop"; readonly commit?: boolean; readonly holdChanges?: true }
  | { readonly v: typeof DAEMON_PROTOCOL_VERSION; readonly id: string; readonly op: "service-hold-admission" }
  | { readonly v: typeof DAEMON_PROTOCOL_VERSION; readonly id: string; readonly op: "restore-lifetime" }
  | { readonly v: typeof DAEMON_PROTOCOL_VERSION; readonly id: string; readonly op: "space-recover"; readonly space: string; readonly candidate: string; readonly holder: string }
  | { readonly v: typeof DAEMON_PROTOCOL_VERSION; readonly id: string; readonly op: "space-intent"; readonly space: string; readonly enabled: boolean; /** The request that turned the space on, which is cancelled. */ readonly undoes?: string }
  | { readonly v: typeof DAEMON_PROTOCOL_VERSION; readonly id: string; readonly op: "manager-start"; readonly space: string }
  | { readonly v: typeof DAEMON_PROTOCOL_VERSION; readonly id: string; readonly op: "manager-repair-cleanup"; readonly space: string; readonly withdrawnOnly?: true }
  | { readonly v: typeof DAEMON_PROTOCOL_VERSION; readonly id: string; readonly op: "manager-status"; readonly space: string; readonly afterRemoval?: true }
  | { readonly v: typeof DAEMON_PROTOCOL_VERSION; readonly id: string; readonly op: "managers-stop" }
  | { readonly v: typeof DAEMON_PROTOCOL_VERSION; readonly id: string; readonly op: "managers-prepare-restart"; readonly checkWorkflowsOnly?: true; readonly holdWorkflowsOnly?: true; readonly checkHostedHandoff?: true }
  | { readonly v: typeof DAEMON_PROTOCOL_VERSION; readonly id: string; readonly op: "managers-abort-restart" }
  /** `spaces`: a request for one account. Launches for these spaces join the repair, launches for other spaces wait
   *  for it to end and then reconcile themselves, and it is refused only while an update is in progress. */
  | { readonly v: typeof DAEMON_PROTOCOL_VERSION; readonly id: string; readonly op: "connectors-repair"; readonly spaces?: readonly string[] }
  | { readonly v: typeof DAEMON_PROTOCOL_VERSION; readonly id: string; readonly op: "spaces"; readonly refresh?: boolean }
  | { readonly v: typeof DAEMON_PROTOCOL_VERSION; readonly id: string; readonly op: "status" }
  | { readonly v: typeof DAEMON_PROTOCOL_VERSION; readonly id: string; readonly op: "status-watch" }
  | { readonly v: typeof DAEMON_PROTOCOL_VERSION; readonly id: string; readonly op: "login-start"; readonly idp: string; readonly clientId?: string; readonly discoveryPins?: { url: string; issuer: string; audience: string } }
  | { readonly v: typeof DAEMON_PROTOCOL_VERSION; readonly id: string; readonly op: "login-cancel"; readonly attempt: string }
  | { readonly v: typeof DAEMON_PROTOCOL_VERSION; readonly id: string; readonly op: "connect-check"; readonly space: string; readonly hosting?: true }
  | { readonly v: typeof DAEMON_PROTOCOL_VERSION; readonly id: string; readonly op: "register"; readonly space: string; readonly repair?: true }
  | { readonly v: typeof DAEMON_PROTOCOL_VERSION; readonly id: string; readonly op: "register-again"; readonly space: string }
  | { readonly v: typeof DAEMON_PROTOCOL_VERSION; readonly id: string; readonly op: "service-connect"; readonly space: string }
  | { readonly v: typeof DAEMON_PROTOCOL_VERSION; readonly id: string; readonly op: "service-disconnect"; readonly space: string; readonly reviewed?: ReviewedServiceDisconnect; readonly provider?: string }
  | { readonly v: typeof DAEMON_PROTOCOL_VERSION; readonly id: string; readonly op: "service-disconnect-review"; readonly space: string }
  | { readonly v: typeof DAEMON_PROTOCOL_VERSION; readonly id: string; readonly op: "service-status"; readonly space: string }
  | { readonly v: typeof DAEMON_PROTOCOL_VERSION; readonly id: string; readonly op: "daemon-handoff" }
  /** `of` names the request on this connection whose final result was read. */
  | { readonly v: typeof DAEMON_PROTOCOL_VERSION; readonly id: string; readonly op: "ack"; readonly of: string };

type ProtocolErrorCode =
  | "BAD_JSON" | "NOT_OBJECT" | "BAD_VERSION" | "UNKNOWN_FIELD" | "BAD_ID" | "UNKNOWN_OP" | "LINE_TOO_LONG"
  | "SCHEMA_INVALID" | "OPERATION_UNKNOWN" | "OPERATION_PARTIAL" | "MANAGER_START_NOT_ADMITTED"
  | "BAD_FIELD" | "LOGIN_IN_PROGRESS" | "TOO_MANY_REQUESTS" | "DEPENDENCY_UNAVAILABLE" | "SPACES_UNAVAILABLE" | "MANAGER_UNAVAILABLE" | "SEATS_ACTIVE" | "AGENTS_RUNNING" | "GENERATION_PENDING"
  | "HANDOFF_UNAVAILABLE" | "HANDOFF_NOT_HELD" | "HANDOFF_CHANGED" | "HANDOFF_BUSY" | "REVIEW_REQUIRED" | "DISCONNECT_ACCOUNT_CHANGED";

export interface DaemonUpdateStatus {
  readonly restartEvidence?: { readonly prepared: boolean; readonly managers: readonly { readonly space: string; readonly seats: number; readonly fenced: boolean }[] };
  readonly channel?: "desktop" | "npm";
  readonly current: string;
  readonly latest?: string;
  readonly lastCheck?: string;
  readonly lastResult: string;
  readonly checkFailed?: true;
  readonly windowsPause?: { readonly version?: string };
  readonly installResult?: { readonly kind: "retry" | "stopped" | "setup-incomplete"; readonly version: string };
  readonly nextAttempt?: string;
  readonly automatic: boolean;
  readonly notify?: boolean;
  readonly failures: number;
  /** The newest release did not start on this machine, and the installation went back to `to`. */
  readonly fallback?: { readonly version: string; readonly to?: string; readonly reason: string; readonly at: string };
}

/** Closed host-side activation state words emitted by the daemon. Bridge-only `"not-confirmed"` never appears on daemon frames. */
export type DaemonGenerationState = "preparing" | "switching" | "retry-pending" | "attempt-failed" | "worker-restarting";

export interface DaemonGenerationMeta {
  readonly state?: DaemonGenerationState;
  readonly agentsWaiting?: true;
}

export interface DaemonStatus {
  readonly logoutCleanupProgress?: true;
  readonly serviceIdentityRepair?: readonly { readonly space: string; readonly damaged?: true; readonly unconfirmed?: true }[];
  readonly hostedHandoff?: true;
  /** This daemon serves the acknowledgement of a final result. */
  readonly acknowledgement?: 1;
  /** The process that was started takes any copy of Node that Cotal made for the service as its own, not only the one it runs on. */
  readonly anyServiceNode?: 1;
  /** Requests that asked for an acknowledgement: still awaiting one, and ended without one. Counts only. */
  readonly handoff?: { readonly unsettled: number; readonly unacknowledged: number };
  readonly runtimeNotice?: string;
  /** Why the service of the app from a Linux package goes on starting with the Node of another version of the app. */
  readonly serviceNodeNotice?: string;
  readonly vitals?: import("@cotal-ai/manager/vitals").ComputerVitals;
  readonly vitalsError?: string;
  readonly computer?: string;
  readonly computerNameWarning?: string;
  /** A daemon write failed with ENOSPC or EDQUOT and its destination has not recovered.
   *  Absent when there is no outstanding observed failure. */
  readonly diskFull?: boolean;
  /** Optional for older daemon clients. Shared with desktop status readers. */
  readonly update?: DaemonUpdateStatus;
  readonly account?: AccountComputerStatus;
  readonly reconnectNotSaved?: readonly string[];
  readonly generation?: {
    readonly installed: string;
    readonly running: string;
    readonly waiting: string;
    readonly state?: DaemonGenerationState;
    readonly agentsWaiting?: true;
  };
  readonly managers?: readonly HostedManager[];
  readonly agents?: readonly HostedAgents[];
  /** The local control listener is bound and verified. It does NOT mean connected to a mesh or Cloud. */
  readonly state: "ready";
  readonly protocol: typeof DAEMON_PROTOCOL_VERSION;
  readonly version: string;
  readonly pid: number;
  readonly startedAt: string;
  readonly uptimeMs: number;
}

export interface HostedAgent {
  readonly name: string;
  readonly id?: string;
  readonly lifecycleUid?: string;
  readonly application: string;
  readonly model?: string;
  readonly cwd: string;
  readonly startedAt: string;
  readonly state: "running" | "exited";
  /** Present for an agent that runs without a terminal, so there is none to open. */
  readonly terminal?: false;
  readonly terminalReason?: "claude-first-run";
}

export type HostedAgents = { readonly space: string; readonly observedAt: string } & (
  | { readonly state: "read"; readonly agents: readonly HostedAgent[] }
  | { readonly state: "unreadable"; readonly message: string; readonly reason?: "list-too-long";
      /** The agent host is not running yet and the service is starting it again, so there is nothing to read. Absent when a running host did not answer. */
      readonly starting?: true }
);

/** A hosted Manager whose connection to its space is down. `offline`: this computer cannot look up the
 *  space's host, so it has no working internet connection. `unreachable`: it can, and the space is not
 *  answering. This also covers a Manager whose start failed and whose broker the daemon independently
 *  checked. The daemon keeps retrying and clears the connection problem when the Manager answers. */
export interface ManagerConnection {
  readonly state: "offline" | "unreachable";
  readonly reason: string;
}

export interface HostedManager {
  readonly retained?: boolean;
  readonly managerVersion?: string;
  readonly connectors?: readonly { readonly agent: string; readonly state: string; readonly reason?: string }[];
  readonly space: string;
  readonly state: "starting" | "answering" | "restarting" | "refused" | "stopping" | "stopped";
  readonly instanceId?: string;
  /** Registration cleanup is pending, or may have run and must be inspected before another request. */
  readonly registrationCleanup?: "pending" | "unknown";
  /** The space has forgotten this computer's Manager. Only the end of its agents isn't confirmed, which keeps the cleanup pending. */
  readonly agentsLeft?: true;
  /** This computer still means to host the space. A disconnect removes it before anything else. */
  readonly hostingIntent?: boolean;
  readonly pid?: number;
  readonly restarts: number;
  /** How many times in a row the agent host exited at start since it last answered. Present only while it is starting or restarting. */
  readonly exitsInARow?: number;
  /** How far this start is. `step` is the part that it is in, and `done` of `total` how far that part is. `startedAt` is when this attempt began. */
  readonly startup?: { readonly elapsedSeconds: number; readonly progress: number; readonly lastLine?: string; readonly startedAt?: string;
    readonly step?: ManagerStartStep; readonly done?: number; readonly total?: number };
  /** When the service starts this agent host again by itself. Present only while it waits to do that. */
  readonly nextTryAt?: string;
  /** What a start waits for before the agent host's program runs. `connectors` and `program` stand there once that takes more than a moment. */
  readonly startupPhase?: { readonly kind: "connector-repair" | "connectors" | "program"; readonly startedAt: string };
  readonly unitUnconfirmedSince?: number;
  readonly reason?: string;
  readonly lastRefusal?: string;
  /** The space refused this instance of the agent host and gave no reason. A person can register this computer again in its place. */
  readonly refusedInstance?: string;
  readonly next?: string;
  readonly lastStop?: "graceful" | "terminated" | "killed";
  readonly observedAt?: string;
  readonly lastExit?: string;
  readonly logError?: string;
  readonly connection?: ManagerConnection;
  /** A live Manager's status exchange refused this computer. The service keeps trying. */
  readonly accessObservation?: "space-access-unconfirmed";
  /** Why this Manager has not started, as the stable code the account report also carries. Absent while it runs.
   *  While it is starting or restarting it is present only when every exit counted in `exitsInARow` had this code. */
  readonly startupFailure?: ManagerStartFailureCode;
  /** Local recovery guidance only, never part of the Cloud failure report. */
  readonly windowsActivationDeferred?: true;
}

/** What a person needs to approve the sign-in, and when the code stops working. */
export interface LoginPrompt {
  readonly verificationUri: string;
  readonly verificationUriComplete: string;
  readonly userCode: string;
  readonly expiresAt: string;
}

/** The single terminal outcome of one sign-in attempt. */
export type LoginResult =
  | { readonly outcome: "signed-in"; readonly idp: string; readonly sub: string; readonly label?: string; readonly previousSub?: string;
      /** The previous account's discovered-space credential files an account switch could not delete. */
      readonly credentialsKept?: readonly { readonly space: string; readonly path: string; readonly reason: string }[];
      /** What this sign-in changes for MCP servers from Cloud, in words for the person. */
      readonly mcpNotice?: string }
  | { readonly outcome: "cancelled" }
  | { readonly outcome: "failed"; readonly reason: "local-state-error"; readonly message: string; readonly remedy?: string }
  | { readonly outcome: "failed"; readonly reason: "denied" | "expired" | "unreachable" | "authorization-refused" | "refused"; readonly message: string;
      /** The address answered, but not the way a Cotal server does: a redirect, another page or no such route. */
      readonly notCotal?: true };

/** The answer to `login-cancel` and to `agent-app-sign-in-cancel`: `cancelled`, `completed` or `not-found`, with the attempt it
 *  names. It is sent only after the named attempt has settled, and a cancel naming an attempt that isn't running stops nothing. */
export type CancelResult =
  | { readonly outcome: "cancelled"; readonly attempt: string }
  | { readonly outcome: "completed"; readonly attempt: string }
  | { readonly outcome: "not-found"; readonly attempt: string };

/** The answer to `connect-check`: whether this daemon could ask the space to register it. It never
 *  means registered or connected. Every `message` is a fixed sentence; `remedy` may name the
 *  registered provider and selected daemon home, never provider response text. */
export type ConnectCheckResult =
  | { readonly outcome: "not-registered" | "not-user-auth" | "not-signed-in" | "unsupported-by-space" | "unreachable" | "refused" | "credential-expired"; readonly space: string; readonly message: string; readonly remedy?: string }
  | { readonly outcome: "local-state-error"; readonly space: string; readonly message: string; readonly remedy?: string; readonly reason?: "saved-service-identity" | "saved-service-request" }
  | { readonly outcome: "account-mismatch"; readonly space: string; readonly pinnedAccountPublicKey: string; readonly observedAccountPublicKey: string; readonly message: string }
  | { readonly outcome: "ready-to-register"; readonly space: string; readonly endpoint: string; readonly instanceId: string; readonly accountPublicKey: string; readonly message: string };

/** The answer to `connect-check` with `hosting`: whether this machine may run an agent host in the space. It never writes anything. */
export type HostingCheckResult =
  | Exclude<ConnectCheckResult, { outcome: "ready-to-register" }>
  | { readonly outcome: "ready-to-host"; readonly space: string; readonly accountPublicKey: string; readonly message: string };

/** The answer to `register`: the stock registration answer for the daemon's own service. None of these
 *  means connected; `registered` is not activated or serving. A readiness outcome other than
 *  ready-to-register is passed through unchanged, with no request sent. */
type RegisterIds = { readonly space: string; readonly requestId: string; readonly endpoint: string; readonly instanceId: string; readonly message: string };
export type RegisterResult =
  | Exclude<ConnectCheckResult, { outcome: "ready-to-register" }>
  | (RegisterIds & { readonly outcome: "approval-required"; readonly proposalId: string })
  | (RegisterIds & { readonly outcome: "pending"; readonly phase: string })
  | (RegisterIds & { readonly outcome: "registered"; readonly witness: { readonly accountPublicKey: string; readonly space: string; readonly endpoint: string; readonly instanceId: string; readonly registrationRevision: number; readonly processEpoch: number } })
  | (RegisterIds & { readonly outcome: "refused"; readonly reason: string })
  | (RegisterIds & { readonly outcome: "unconfirmed" })
  | { readonly outcome: "conflict"; readonly space: string; readonly requestId: string; readonly message: string };

/** The daemon's own service connection to a space. Only `connected` claims a connection: the broker
 *  accepted the service connection AND the space accepted it as ready. Every `message` is fixed text,
 *  and `reason` is a fixed stock code (or `unrecognized`). */
export type ServiceConnectionState =
  | "not-requested" | "not-registered" | "not-signed-in" | "unsupported" | "approval-pending" | "registering" | "refused" | "account-mismatch" | "conflict"
  | "connecting" | "connected" | "reconnect-not-saved" | "unavailable" | "ended" | "disconnected" | "local-state-error" | "credential-not-yet-valid" | "credential-expired";
export interface ServiceConnectionResult {
  readonly registrationRepairUnconfirmed?: true;
  readonly removedRecords?: readonly string[];
  readonly remedy?: string;
  readonly manager?: HostedManager;
  readonly space: string;
  readonly state: ServiceConnectionState;
  readonly message: string;
  readonly instanceId?: string;
  readonly reason?: string;
}

/** A space of an account that isn't listed here, because something else on this computer has its name. */
export interface TakenName {
  readonly space: string;
  /** What the account calls its space, and the address of the account's sign-in. */
  readonly label: string;
  readonly provider: string;
  /** What has the name: an entry added by hand, a space that this computer runs itself, or a space of another account. */
  readonly held: "by-hand" | "here" | "account";
  /** Where the entry added by hand points. */
  readonly server?: string;
  /** Commands that name no space use this one. */
  readonly selected?: true;
  /** What the person's yes is for. Absent where the name can't change hands now. */
  readonly permit?: { readonly owner: string; readonly id: string; readonly entry: string };
}

export interface DaemonSpaces {
  readonly kind: "spaces";
  readonly refresh: "not-requested" | "not-signed-in" | "complete" | "partial" | "failed";
  readonly unreadable: number;
  readonly collisions: number;
  /** The listed space names a different local registration already holds. `collisions` counts them. */
  readonly collisionSpaces?: readonly string[];
  /** The same spaces with what has each name. */
  readonly taken?: readonly TakenName[];
  readonly failedProviders?: readonly string[];
  readonly signedInProviders?: readonly string[];
  readonly spaces: readonly { readonly space: string; readonly label: string; readonly catalogId?: string; readonly kind?: string; readonly role?: string; readonly mode: "auth" | "open" | "user"; readonly idp?: string }[];
}

type Envelope = { readonly v: typeof DAEMON_PROTOCOL_VERSION; readonly id: string | null };
/** The reply to `service-hold-admission`: the status snapshot plus the hold's token, which only the holder ever receives. */
export type ServiceHoldResult = DaemonStatus & { readonly holdToken: string };
export type AgentAppVersions = { apps: Array<{ name: string } & (
  | { state: "installed"; version: string }
  | { state: "missing" | "unreported" }
)> };
export type AgentAppApproval = { readonly kind: "device-code"; readonly url: string; readonly userCode: string };
export type DaemonResponse =
  | (Envelope & { readonly ok: true; readonly result: AgentAppVersions | AppManagementAnswer | AppAccountAnswer | AgentAppResult | HostedManager | DaemonSpaces | DaemonStatus | ServiceHoldResult | LogoutResult | LogoutReview | FileAccessResult | CancelResult | ConnectCheckResult | HostingCheckResult | RegisterResult | ServiceConnectionResult | ServiceDisconnectReview | { readonly argv: readonly string[] } })
  | (Envelope & { readonly ok: false; readonly error: { readonly code: ProtocolErrorCode | import("@cotal-ai/workspace").CommandFailure["code"]; readonly message: string; readonly file?: string; readonly remedy?: string; readonly outcome?: "failed" | "refused" | "unknown" | "partial"; readonly changed?: readonly LogoutChange[]; readonly agents?: readonly LogoutRunningAgent[]; readonly detail?: Record<string, unknown>; readonly review?: LogoutReview | ServiceDisconnectReview; readonly repair?: { readonly targets: readonly FileAccessTarget[] } } })
  | (Envelope & { readonly ok: true; readonly event: "login-prompt"; readonly attempt: string; readonly prompt: LoginPrompt })
  | (Envelope & { readonly ok: true; readonly event: "login-result"; readonly attempt: string; readonly result: LoginResult })
  /** `attempt` comes on the first progress frame of every agent-app change the service runs: the id `agent-app-sign-in-cancel` names. */
  | (Envelope & { readonly ok: true; readonly event: "agent-app-progress"; readonly line: string } & (
    { readonly attempt?: string; readonly approval?: never } | { readonly attempt: string; readonly approval: AgentAppApproval }
  ))
  | (Envelope & { readonly ok: true; readonly event: "logout-cleanup" })
  | (Envelope & { readonly ok: true; readonly event: "status"; readonly result: DaemonStatus });

const ENVELOPE_KEYS = new Set(["v", "id", "op", "ack"]);
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
/** An attempt id is daemon-minted: 22 characters of base64url. */
const ATTEMPT_PATTERN = /^[A-Za-z0-9_-]{22}$/;
const MAX_CLIENT_ID = 128;
/** A space name as it appears in a subject token. */
export const SPACE_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** Whether a registry name can be addressed by a scoped daemon request. */
export function isDaemonSpaceName(space: unknown): space is string {
  return typeof space === "string" && SPACE_PATTERN.test(space);
}

/** A parsed request, with `ack` when the requester asked to acknowledge its final result. */
export type ParsedDaemonRequest = DaemonRequest & { readonly ack?: true };
type ParsedRequest = { readonly ok: true; readonly request: ParsedDaemonRequest } | { readonly ok: false; readonly id: string | null; readonly code: ProtocolErrorCode; readonly message: string };

const bad = (id: string | null, message: string): ParsedRequest => ({ ok: false, id, code: "BAD_FIELD", message });

/** Parse one line (without its newline). Pure: it decides, it does nothing. */
export function parseRequest(line: string): ParsedRequest {
  if (Buffer.byteLength(line, "utf8") + 1 > MAX_LINE_BYTES) return { ok: false, id: null, code: "LINE_TOO_LONG", message: `request exceeds ${MAX_LINE_BYTES} bytes` };
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return { ok: false, id: null, code: "BAD_JSON", message: "request is not valid JSON" };
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, id: null, code: "NOT_OBJECT", message: "request must be a JSON object" };
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === "string" && ID_PATTERN.test(obj.id) ? obj.id : null;
  const op = typeof obj.op === "string" && (DAEMON_OPS as readonly string[]).includes(obj.op) ? (obj.op as DaemonOp) : undefined;
  const fields = op ? OP_FIELDS[op] : { required: [], optional: [] };
  for (const k of Object.keys(obj)) {
    if (!ENVELOPE_KEYS.has(k) && !fields.required.includes(k) && !fields.optional.includes(k)) return op === "logout-repair" ? bad(id, "unexpected logout-repair field") : { ok: false, id, code: "UNKNOWN_FIELD", message: `unknown request field ${JSON.stringify(k)}` };
  }
  if (obj.v !== DAEMON_PROTOCOL_VERSION) return { ok: false, id, code: "BAD_VERSION", message: `unsupported protocol version ${JSON.stringify(obj.v)}; this daemon speaks ${DAEMON_PROTOCOL_VERSION}` };
  if (id === null) return { ok: false, id: null, code: "BAD_ID", message: "request id must be 1-64 characters of [A-Za-z0-9_-]" };
  if (!op) return { ok: false, id, code: "UNKNOWN_OP", message: `unknown op ${JSON.stringify(obj.op)}` };
  const ackRefusal = ackFieldRefusal(obj, op);
  if (ackRefusal) return bad(id, ackRefusal);
  const parsed = parseOp(obj, op, id);
  return parsed.ok && obj.ack === true ? { ok: true, request: { ...parsed.request, ack: true } } : parsed;
}

/** Why an `ack` field is refused, or nothing when it may stand. Only `true` on an op that takes an acknowledgement. */
function ackFieldRefusal(obj: Record<string, unknown>, op: DaemonOp): string | undefined {
  if (obj.ack === undefined) return undefined;
  if (obj.ack !== true) return "ack must be true when present";
  // `name` without a name reads the status back, and `check` only looks at a sign-out, so both are reads.
  if (!TAKES_ACK[op] || (op === "name" && obj.name === undefined) || (op === "agent-app-sign-out" && obj.check !== undefined)) return `${op} does not acknowledge its result`;
  return undefined;
}

type AgentAppOp = Extract<DaemonOp, `agent-app${string}`>;
const isAgentAppOp = (op: DaemonOp): op is AgentAppOp => op.startsWith("agent-app");

function parseAgentAppOp(obj: Record<string, unknown>, op: AgentAppOp, id: string): ParsedRequest {
  const v = DAEMON_PROTOCOL_VERSION;
  if (op === "agent-app-manage" || op === "agent-app-account") {
    const caller = obj.caller as AppOperationCaller | undefined;
    const keys = ["space", "instance", "owner", "actor", "lifecycle"] as const;
    if (!caller || typeof caller !== "object" || Object.keys(caller).length !== keys.length || !keys.every(key => Object.hasOwn(caller, key) && isDaemonSpaceName(caller[key])))
      return bad(id, "invalid hosted application request");
    if (op === "agent-app-manage") {
      const request = parseHostedAppRequest(obj.request);
      return request ? { ok: true, request: { v, id, op, caller, request } } : bad(id, "invalid hosted application request");
    }
    const request = parseHostedAccountRequest(obj.request);
    return request ? { ok: true, request: { v, id, op, caller, request } } : bad(id, "invalid hosted application request");
  }
  const appVersion = typeof obj.appVersion === "string" && /^[A-Za-z0-9.+-]{1,80}$/.test(obj.appVersion) ? obj.appVersion : undefined;
  if (op === "agent-app-sign-out") {
    const { name, check, stop } = obj;
    if (!appVersion || (name !== "claude" && name !== "codex")) return bad(id, "invalid application sign-out");
    if (check === true && stop === undefined) return { ok: true, request: { v, id, op, appVersion, name, check } };
    if (check === undefined && signOutTargets(stop)) return { ok: true, request: { v, id, op, appVersion, name, stop } };
    return bad(id, "invalid sign-out confirmation");
  }
  if (op === "agent-app-versions") {
    const { space, instanceId, pid } = obj;
    if (!isDaemonSpaceName(space) || typeof instanceId !== "string" || !ID_PATTERN.test(instanceId) || typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0)
      return bad(id, "invalid hosted Manager identity");
    return { ok: true, request: { v, id, op, space, instanceId, pid } };
  }
  if (op === "agent-apps") {
    if (!appVersion) return bad(id, "invalid desktop version");
    if (obj.refresh !== undefined && typeof obj.refresh !== "boolean") return bad(id, "refresh must be a boolean");
    return { ok: true, request: { v, id, op, appVersion, ...(obj.refresh ? { refresh: true } : {}) } };
  }
  if (op === "agent-app-sign-in-cancel") {
    if (!appVersion || typeof obj.attempt !== "string" || !ATTEMPT_PATTERN.test(obj.attempt)) return bad(id, "invalid desktop version or sign-in attempt");
    return { ok: true, request: { v, id, op, appVersion, attempt: obj.attempt } };
  }
  if (op === "agent-app-install" || op === "agent-app-update" || op === "agent-app-remove" || op === "agent-app-sign-in") {
    if (!appVersion || typeof obj.name !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(obj.name)) return bad(id, "invalid desktop version or application name");
    if (op === "agent-app-sign-in" && obj.elsewhere !== undefined) {
      if (obj.elsewhere !== true) return bad(id, "elsewhere must be true when present");
      return { ok: true, request: { v, id, op, appVersion, name: obj.name, elsewhere: true } };
    }
    return { ok: true, request: { v, id, op, appVersion, name: obj.name } };
  }
  const space = obj.space === undefined ? undefined : isDaemonSpaceName(obj.space) ? obj.space : null;
  if (!appVersion || typeof obj.name !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(obj.name) || space === null) return bad(id, "invalid desktop version, application name or space");
  return { ok: true, request: { v, id, op, appVersion, name: obj.name, ...(space !== undefined ? { space } : {}) } };
}

function parseOp(obj: Record<string, unknown>, op: DaemonOp, id: string): ParsedRequest {
  const v = DAEMON_PROTOCOL_VERSION;
  if (isAgentAppOp(op)) return parseAgentAppOp(obj, op, id);
  if (op === "update-settings") {
    if ([obj.auto, obj.notify].some(value => value !== undefined && typeof value !== "boolean")) return bad(id, "auto and notify must be booleans");
    return { ok: true, request: { v, id, op, ...(obj.auto !== undefined ? { auto: obj.auto as boolean } : {}), ...(obj.notify !== undefined ? { notify: obj.notify as boolean } : {}) } };
  }
  if (op === "update-check") return { ok: true, request: { v, id, op } };
  if (op === "name") {
    try { return { ok: true, request: { v, id, op, ...(obj.name !== undefined ? { name: computerName(obj.name) } : {}) } }; }
    catch (error) { return bad(id, error instanceof Error ? error.message : "invalid computer name"); }
  }
  if (op === "space-recover") {
    if (!isDaemonSpaceName(obj.space) || typeof obj.candidate !== "string" || !/^[0-9a-f]{64}$/.test(obj.candidate) || typeof obj.holder !== "string" || obj.holder.length > 2048) return bad(id, "invalid custody recovery");
    try { return { ok: true, request: { v, id, op, space: obj.space, candidate: obj.candidate, holder: normalizeIdpUrl(obj.holder) } }; }
    catch { return bad(id, "invalid custody recovery"); }
  }
  if (op === "space-intent") {
    if (!isDaemonSpaceName(obj.space) || typeof obj.enabled !== "boolean") return bad(id, "space and enabled must name a space and a boolean");
    if (obj.undoes !== undefined && (obj.enabled || typeof obj.undoes !== "string" || !ID_PATTERN.test(obj.undoes))) return bad(id, "undoes must name the request that turned the space on");
    return { ok: true, request: { v, id, op, space: obj.space, enabled: obj.enabled, ...(obj.undoes !== undefined ? { undoes: obj.undoes } : {}) } };
  }
  if (op === "agent-stop" || op === "agent-terminal") {
    if (!isDaemonSpaceName(obj.space) || !isAgentLifecycleUid(obj.lifecycleUid)) return bad(id, "invalid local agent selection");
    return { ok: true, request: { v, id, op, space: obj.space, lifecycleUid: obj.lifecycleUid } };
  }
  if (op === "spaces") {
    if (obj.refresh !== undefined && typeof obj.refresh !== "boolean") return bad(id, "refresh must be a boolean");
    return { ok: true, request: { v, id, op, ...(obj.refresh !== undefined ? { refresh: obj.refresh } : {}) } };
  }
  if (op === "daemon-stop" || op === "daemon-retain-stop") {
    if (obj.commit !== undefined && typeof obj.commit !== "boolean") return bad(id, "commit must be a boolean");
    if (obj.holdChanges !== undefined && (obj.holdChanges !== true || obj.commit)) return bad(id, "holdChanges must be true and cannot be combined with commit");
    return { ok: true, request: { v, id, op, ...(obj.commit !== undefined ? { commit: obj.commit } : {}), ...(obj.holdChanges ? { holdChanges: true as const } : {}) } };
  }
  if (op === "connectors-repair") {
    if (obj.spaces === undefined) return { ok: true, request: { v, id, op } };
    if (!Array.isArray(obj.spaces) || obj.spaces.length > 256 || !obj.spaces.every(isDaemonSpaceName)) return bad(id, "spaces must name at most 256 spaces");
    return { ok: true, request: { v, id, op, spaces: [...new Set(obj.spaces as string[])] } };
  }
  if (op === "managers-prepare-restart") {
    if (obj.checkWorkflowsOnly !== undefined && obj.checkWorkflowsOnly !== true) return bad(id, "checkWorkflowsOnly must be true when present");
    if (obj.holdWorkflowsOnly !== undefined && (obj.holdWorkflowsOnly !== true || obj.checkWorkflowsOnly)) return bad(id, "holdWorkflowsOnly must be true and cannot be combined with checkWorkflowsOnly");
    if (obj.checkHostedHandoff !== undefined && (obj.checkHostedHandoff !== true || obj.checkWorkflowsOnly || obj.holdWorkflowsOnly)) return bad(id, "checkHostedHandoff must be true and cannot be combined with workflow checks");
    return { ok: true, request: { v, id, op, ...(obj.checkWorkflowsOnly ? { checkWorkflowsOnly: true } : {}), ...(obj.holdWorkflowsOnly ? { holdWorkflowsOnly: true } : {}), ...(obj.checkHostedHandoff ? { checkHostedHandoff: true } : {}) } };
  }
  if (op === "daemon-handoff") return { ok: true, request: { v, id, op } };
  if (op === "ack") {
    if (typeof obj.of !== "string" || !ID_PATTERN.test(obj.of) || obj.of === id) return bad(id, "of must name another request on this connection");
    return { ok: true, request: { v, id, op, of: obj.of } };
  }
  if (op === "status" || op === "status-watch" || op === "restore-lifetime" || op === "service-hold-admission" || op === "managers-stop" || op === "managers-abort-restart") return { ok: true, request: { v, id, op } };
  if (op === "login-cancel") {
    if (typeof obj.attempt !== "string" || !ATTEMPT_PATTERN.test(obj.attempt)) return bad(id, "attempt must be the 22-character attempt id from login-prompt");
    return { ok: true, request: { v, id, op, attempt: obj.attempt } };
  }
  if (op === "service-disconnect") {
    if (!isDaemonSpaceName(obj.space) || (obj.reviewed !== undefined && !isReviewedServiceDisconnect(obj.reviewed))) return bad(id, "reviewed must contain unique agent lifecycle IDs or null, for a valid space");
    let provider: string | undefined;
    if (obj.provider !== undefined) {
      if (typeof obj.provider !== "string" || obj.provider.length > 2048) return bad(id, "invalid disconnect provider");
      try { provider = normalizeIdpUrl(obj.provider); } catch { return bad(id, "invalid disconnect provider"); }
    }
    return { ok: true, request: { v, id, op, space: obj.space, ...(obj.reviewed !== undefined ? { reviewed: obj.reviewed } : {}), ...(provider !== undefined ? { provider } : {}) } };
  }
  if (op === "manager-start" || op === "manager-status" || op === "manager-repair-cleanup" || op === "connect-check" || op === "register" || op === "register-again" || op === "service-connect" || op === "service-disconnect-review" || op === "service-status") {
    if (!isDaemonSpaceName(obj.space)) return bad(id, "space must be 1-64 characters of [A-Za-z0-9_-]");
    if (op === "manager-status" && obj.afterRemoval !== undefined) {
      if (obj.afterRemoval !== true) return bad(id, "afterRemoval must be true when present");
      return { ok: true, request: { v, id, op, space: obj.space, afterRemoval: true } };
    }
    if (op === "manager-repair-cleanup" && obj.withdrawnOnly !== undefined) {
      if (obj.withdrawnOnly !== true) return bad(id, "withdrawnOnly must be true when present");
      return { ok: true, request: { v, id, op, space: obj.space, withdrawnOnly: true } };
    }
    if (op === "connect-check" && obj.hosting !== undefined) {
      if (obj.hosting !== true) return bad(id, "hosting must be true when present");
      return { ok: true, request: { v, id, op, space: obj.space, hosting: true } };
    }
    if (op === "register" && obj.repair !== undefined) {
      if (obj.repair !== true) return bad(id, "repair must be true when present");
      return { ok: true, request: { v, id, op, space: obj.space, repair: true } };
    }
    return { ok: true, request: { v, id, op, space: obj.space } };
  }
  if (typeof obj.idp !== "string") return bad(id, "idp must be the provider's auth base URL");
  let idp: string;
  try {
    idp = normalizeIdpUrl(obj.idp);
  } catch {
    return bad(id, "idp must be an HTTPS auth URL, or an HTTP loopback IP URL, without embedded credentials, a query or a fragment");
  }
  if (op === "logout-review") {
    if ([obj.local, obj.localOnly].some(value => value !== undefined && typeof value !== "boolean")) return bad(id, "local and localOnly must be booleans");
    return { ok: true, request: { v, id, op, idp, local: obj.local as boolean | undefined, localOnly: obj.localOnly as boolean | undefined } };
  }
  if (op === "logout-repair") {
    if (!isFileAccessTargets(obj.targets)) return bad(id, "targets must name unique file access changes");
    return { ok: true, request: { v, id, op, idp, targets: obj.targets } };
  }
  if (op === "logout") {
    if (obj.deleteDamagedSession !== undefined) {
      if (!validSignInDeletion(obj.deleteDamagedSession) || [obj.local, obj.stopAgents, obj.fixPermissions, obj.localOnly, obj.cleanupProgress, obj.reviewed].some(value => value !== undefined)) return bad(id, "invalid damaged sign-in deletion request");
      return { ok: true, request: { v, id, op, idp, deleteDamagedSession: obj.deleteDamagedSession } };
    }
    if (obj.fixPermissions === true) return { ok: true, request: { v, id, op, idp, fixPermissions: true } };
    if ([obj.cleanupProgress, obj.finishHere].some(value => value !== undefined && value !== true)) return bad(id, "cleanupProgress and finishHere must be true when supplied");
    if ([obj.local, obj.stopAgents, obj.fixPermissions, obj.localOnly].some(value => value !== undefined && typeof value !== "boolean")) return bad(id, "local, stopAgents, fixPermissions, and localOnly must be booleans");
    let reviewed: ReviewedLogout | undefined;
    if (obj.reviewed !== undefined) {
      if (obj.stopAgents !== true || !isReviewedLogout(obj.reviewed)) return bad(id, "reviewed must be a valid logout review and requires stopAgents: true");
      reviewed = obj.reviewed;
    }
    return {
      ok: true,
      request: {
        v,
        id,
        op,
        idp,
        ...(obj.local !== undefined ? { local: obj.local as boolean } : {}),
        ...(obj.stopAgents !== undefined ? { stopAgents: obj.stopAgents as boolean } : {}),
        ...(obj.fixPermissions !== undefined ? { fixPermissions: obj.fixPermissions as boolean } : {}),
        ...(obj.localOnly !== undefined ? { localOnly: obj.localOnly as boolean } : {}),
        ...(reviewed ? { reviewed } : {}),
        ...(obj.finishHere === true ? { finishHere: true as const } : {}),
        ...(obj.cleanupProgress === true ? { cleanupProgress: true as const } : {}),
      },
    };
  }
  if (obj.clientId !== undefined && (typeof obj.clientId !== "string" || !obj.clientId.trim() || obj.clientId.length > MAX_CLIENT_ID)) return bad(id, `clientId must be a non-empty string of at most ${MAX_CLIENT_ID} characters`);
  let discoveryPins: { url: string; issuer: string; audience: string } | undefined;
  if (obj.discoveryPins !== undefined) {
    const pins = obj.discoveryPins;
    if (!pins || typeof pins !== "object" || Array.isArray(pins)) return bad(id, "discoveryPins must contain url, issuer and audience");
    const p = pins as Record<string, unknown>;
    if (Object.keys(p).length !== 3 || !["url", "issuer", "audience"].every(key => typeof p[key] === "string" && (p[key] as string).trim().length > 0)) return bad(id, "discoveryPins must contain only non-empty url, issuer and audience strings");
    try {
      for (const value of [p.url, p.issuer] as string[]) {
        const u = new URL(value);
        if (value !== value.trim() || u.protocol !== "https:" || u.username || u.password || value.includes("?") || value.includes("#")) throw new Error("invalid pins");
      }
      if (normalizeIdpUrl(p.url as string) !== idp) throw new Error("provider mismatch");
    } catch { return bad(id, "discoveryPins must use HTTPS URLs and match idp"); }
    discoveryPins = { url: p.url as string, issuer: p.issuer as string, audience: p.audience as string };
  }
  return { ok: true, request: { v, id, op, idp, ...(discoveryPins ? { discoveryPins } : {}), ...(obj.clientId !== undefined ? { clientId: obj.clientId as string } : {}) } };
}

export function encode(msg: DaemonResponse | DaemonRequest): string {
  return `${JSON.stringify(msg)}\n`;
}
