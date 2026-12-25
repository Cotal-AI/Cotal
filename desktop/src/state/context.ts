import type { Bridge } from "../lib/bridge";
import type { Native } from "../lib/native";
import type { Operations } from "../lib/operations";
import type { Store } from "../lib/store";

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
  /** Says something that has no row of its own. */
  tell(text: string, problem?: boolean): void;
}
