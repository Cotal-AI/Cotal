/** How this computer's service manager replaces the recorded service while its hosted Managers keep running. */
import type { DaemonPaths } from "./endpoint.js";
import type { UnitReceipt } from "./install.js";
import { darwinMoveHost } from "./retained-service-darwin.js";
import { linuxMoveHost } from "./retained-service-linux.js";
import { windowsMoveHost } from "./retained-service-win32.js";

/** One process, told apart from a later one with the same pid. */
export interface ServiceProcess { readonly pid: number; readonly birth: string }
/** The run of the recorded service that holds a process: systemd's invocation or Task Scheduler's own process. */
export interface ServiceRun { readonly id: string }

export interface MoveHost {
  readonly mechanism: "systemd-user" | "launchd-agent" | "scheduled-task";
  /** The definition this installation would record in the receipt's place. */
  render(paths: DaemonPaths, home: string | undefined, receipt: UnitReceipt): string;
  /** The receipt names this daemon home's definition file and its bytes. Says nothing about what is loaded. */
  assertRecorded(paths: DaemonPaths, home: string | undefined, receipt: UnitReceipt): void;
  /** The recorded file still has these bytes. */
  assertSource(path: string, sha256: string): void;
  /** The run that holds `owner`. Undefined when the service manager runs something else; refuses a definition other than the recorded one. */
  running(receipt: UnitReceipt, source: string, owner: ServiceProcess): ServiceRun | undefined;
  /** Make the service manager use the file on disk in place of one of the `known` definitions. Leaves a running service alone. */
  publish(receipt: UnitReceipt, known: readonly string[]): void;
  /** Publishing left the reviewed run in place. */
  undisturbed(receipt: UnitReceipt, source: string, owner: ServiceProcess, run: ServiceRun): boolean;
  /** End the held service with its Managers kept. `sent` runs once the end can no longer be taken back. True once it is proven. */
  end(commit: (sent: () => void) => Promise<unknown>, sent: () => void, receipt: UnitReceipt, owner: ServiceProcess, run: ServiceRun): Promise<boolean>;
  /** Start the definition on disk if the service manager runs nothing. */
  start(receipt: UnitReceipt): Promise<void>;
  /** End a run that never became the service. The caller holds the service's lock. False when its end is not proven. */
  clear(receipt: UnitReceipt, known: readonly string[]): Promise<boolean>;
  /** Start the previous definition after a restore. */
  restart(paths: DaemonPaths, home: string | undefined, receipt: UnitReceipt, source: string): Promise<void>;
  /** The run that holds `owner` was started from the recorded program. */
  runsRecorded(paths: DaemonPaths, home: string | undefined, receipt: UnitReceipt, source: string, owner: ServiceProcess): boolean;
}

export const moveHost: MoveHost | undefined = process.platform === "linux" ? linuxMoveHost : process.platform === "darwin" ? darwinMoveHost
  : process.platform === "win32" ? windowsMoveHost : undefined;
