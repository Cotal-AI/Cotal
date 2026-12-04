import type { DaemonRequest, DaemonResponse } from "./protocol.js";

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

export function negotiateDaemonWorkerProtocol(owner: readonly number[], worker: readonly number[]): number {
  const selected = Math.max(...owner.filter(version => worker.includes(version)));
  if (!Number.isSafeInteger(selected) || selected < 1) {
    throw new Error(`Incompatible daemon worker protocol: owner supports [${owner.join(", ")}]; worker requires one of [${worker.join(", ")}]`);
  }
  return selected;
}
