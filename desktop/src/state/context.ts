import type { Bridge } from "../lib/bridge";
import type { Native } from "../lib/native";
import type { Operations } from "../lib/operations";
import type { Store } from "../lib/store";
import type { ServiceAction } from "../service-manage";

/** What the app says about itself and the computer it runs on. */
export interface Facts {
  readonly platform: string;
  readonly arch: string;
  readonly version?: string;
  readonly computer?: string;
  readonly details?: string;
  /** How this Linux copy was installed. "unknown" once it was read and could not be told. */
  readonly linuxPackage?: "deb" | "rpm" | "unknown";
  /** The window is closed or minimised to the tray. */
  readonly hidden: boolean;
}

export interface Context {
  readonly native: Native;
  readonly bridge: Bridge;
  readonly operations: Operations;
  readonly facts: Store<Facts>;
  /** Says something that has no row of its own. The number is for taking it back with `untell`. */
  tell(text: string, problem?: boolean, command?: string): number;
  /** Whether it was still there: the person may have closed it. */
  untell(id: number): boolean;
  /** Asks before the background service stops, restarts or is removed. `answered` clears what led here, once the person said yes. */
  ask(what: ServiceAction, answered?: () => void): void;
  /** Says that another run of the service took the place of the one that was asked about, and asks about that one. False while another
   *  question about the service is open. */
  changed(what: ServiceAction): boolean;
}
