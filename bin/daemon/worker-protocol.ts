import { dirname, join } from "node:path";
import { DAEMON_MANAGER_START_READ_TIMEOUT_MS, type DaemonRequest, type DaemonResponse, type DaemonStatus, type ServiceConnectionResult } from "./protocol.js";
import type { DaemonPeerLifetime } from "./lifetime.js";

export const DAEMON_OWNER_PROTOCOLS: readonly number[] = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
export const DAEMON_WORKER_PROTOCOLS: readonly number[] = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
export const MANAGER_START_ADMISSION_PROTOCOL = 2;
export const LOGOUT_REVIEW_PROTOCOL = 3;
export const SERVICE_DISCONNECT_REVIEW_PROTOCOL = 4;
export const REQUEST_DISCONNECT_PROTOCOL = 5;
export const ACCOUNT_DISCONNECT_PROTOCOL = 6;
/** An older worker turns the space off, whatever else has happened to it. */
export const TAKE_BACK_PROTOCOL = 7;
export const DAMAGED_SIGN_IN_PROTOCOL = 8;
export const REMOTE_APP_MANAGEMENT_PROTOCOL = 9;
export const REMOTE_APP_ACCOUNT_PROTOCOL = 10;
/** The oldest worker that knows a request which a Manager passes on for Cotal Cloud. */
export const remoteAppProtocol = ({ op }: { readonly op: string }): number | undefined =>
  op === "agent-app-manage" ? REMOTE_APP_MANAGEMENT_PROTOCOL : op === "agent-app-account" ? REMOTE_APP_ACCOUNT_PROTOCOL : undefined;

export type WorkerRequest = Exclude<DaemonRequest, { op: "daemon-stop" | "daemon-retain-stop" | "service-hold-admission" | "restore-lifetime" | "status-watch" | "daemon-handoff" | "ack" }>;

/** A sign-in and a look at a sign-out end with the request that asked for them. A sign-out that stops agents is told to its end. */
export const endsWithItsRequest = (request: { readonly op: string }): boolean =>
  request.op === "agent-app-sign-in" || request.op === "agent-app-sign-out" && "check" in request;

export interface WorkerConnection {
  readonly write: (frame: DaemonResponse) => Promise<void>;
  readonly replyTask: (task: Promise<unknown>) => void;
  /** Admission tracks streams to settlement; the connection does not drain them as replies. */
  readonly background?: (task: Promise<unknown>) => void;
  readonly loginStarted: (attempt: string) => void;
  readonly loginFinished: (attempt: string) => void;
  readonly restartOwner: () => string;
  readonly peerLifetime?: DaemonPeerLifetime;
  readonly admitManagerStart?: () => Promise<boolean>;
  readonly disconnect?: { readonly watch: (callback: () => void) => () => void; readonly closed: () => boolean };
}

export const DAEMON_WORKER_CALL_TIMEOUT_MS = 90_000;
// Reserve local IPC transit and reply time on either side of the owner's timers.
export const DAEMON_MANAGER_START_REPLY_MARGIN_MS = 10_000;
export const DAEMON_MANAGER_START_QUEUE_TIMEOUT_MS = DAEMON_MANAGER_START_READ_TIMEOUT_MS
  - DAEMON_WORKER_CALL_TIMEOUT_MS - DAEMON_MANAGER_START_REPLY_MARGIN_MS;
export const AGENT_APP_SIGN_IN_TIMEOUT_MS = 10 * 60_000;

export interface WorkerLaunchTicket {
  readonly unit: string;
  readonly nonce: string;
  readonly version: string;
}

export type WorkerToOwner =
  | ({ kind: "hello"; protocols: readonly number[]; invocation: string } & WorkerLaunchTicket)
  | ({ kind: "reject"; error: string; invocation: string } & WorkerLaunchTicket)
  | { kind: "status"; version: number; status: DaemonStatus }
  | { kind: "manager-start-at-head"; version: number; id: number }
  | { kind: "request-settled"; version: number; id: number }
  | { kind: "reply"; version: number; id: number; frame: DaemonResponse }
  | { kind: "login-started" | "login-finished"; version: number; id: number; attempt: string };

export type OwnerToWorker =
  | { kind: "offer"; protocols: readonly number[] }
  | { kind: "welcome"; version: number; services: readonly ServiceConnectionResult[] }
  | { kind: "service-state"; version: number; services: readonly ServiceConnectionResult[] }
  | { kind: "reject"; error: string }
  | { kind: "manager-start-admission"; version: number; id: number; granted: boolean }
  | { kind: "request-disconnected"; version: number; id: number }
  | { kind: "request"; version: number; id: number; request: WorkerRequest; restartOwner?: string; peerLifetime?: DaemonPeerLifetime };

export function workerProtocolVersions(value: unknown): readonly number[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 16 || value.some(version => !Number.isSafeInteger(version) || version < 1))
    throw new Error("Invalid daemon worker protocol advertisement");
  return value;
}

export function negotiateDaemonWorkerProtocol(owner: readonly number[], worker: readonly number[]): number {
  const selected = Math.max(...owner.filter(version => worker.includes(version)));
  if (!Number.isSafeInteger(selected) || selected < 1) {
    throw new Error(`Incompatible daemon worker protocol: owner supports [${owner.join(", ")}]; worker requires one of [${worker.join(", ")}]`);
  }
  return selected;
}

export const workerSocketPath = (socket: string) => join(dirname(socket), "worker.sock");

export function workerRequestMutates(request: WorkerRequest): boolean {
  if (request.op === "agent-app-sign-out" && "check" in request) return false;
  switch (request.op) {
    case "agent-app-manage":
    case "agent-app-account": return request.request.op !== "read";
    case "agent-app-versions":
    case "agent-apps":
    case "connect-check":
    case "login-start":
    case "login-cancel":
    case "logout-review":
    case "agent-app-sign-in-cancel":
    case "manager-status":
    case "service-status":
    case "service-disconnect-review":
    case "spaces":
    case "status": return false;
    default: return true;
  }
}
