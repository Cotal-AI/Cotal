import { dirname, join } from "node:path";
import type { DaemonRequest, DaemonResponse, DaemonStatus, ServiceConnectionResult } from "./protocol.js";

export const DAEMON_OWNER_PROTOCOLS: readonly number[] = [1];
export const DAEMON_WORKER_PROTOCOLS: readonly number[] = [1];

export type WorkerRequest = Exclude<DaemonRequest, { op: "daemon-stop" | "service-hold-admission" | "restore-lifetime" | "status-watch" }>;

export interface WorkerConnection {
  readonly write: (frame: DaemonResponse) => Promise<void>;
  readonly replyTask: (task: Promise<unknown>) => void;
  readonly loginStarted: (attempt: string) => void;
  readonly loginFinished: (attempt: string) => void;
  readonly restartOwner: () => string;
}

export const DAEMON_WORKER_CALL_TIMEOUT_MS = 90_000;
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
  | { kind: "request-settled"; version: number; id: number }
  | { kind: "reply"; version: number; id: number; frame: DaemonResponse }
  | { kind: "login-started" | "login-finished"; version: number; id: number; attempt: string };

export type OwnerToWorker =
  | { kind: "offer"; protocols: readonly number[] }
  | { kind: "welcome"; version: number; services: readonly ServiceConnectionResult[] }
  | { kind: "service-state"; version: number; services: readonly ServiceConnectionResult[] }
  | { kind: "reject"; error: string }
  | { kind: "request"; version: number; id: number; request: WorkerRequest; restartOwner?: string };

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
  switch (request.op) {
    case "agent-apps":
    case "connect-check":
    case "login-start":
    case "login-cancel":
    case "manager-status":
    case "service-status":
    case "spaces":
    case "status": return false;
    default: return true;
  }
}
