import type { EpCaller, Identity, RunAdmission, RunHostDrive, RunHostOutcome } from "@cotal-ai/core";
import type { NatsConnection } from "@nats-io/transport-node";

export interface HostedRun {
  readonly runId: string;
  readonly takeoverId: string;
  readonly epoch: number;
  /** The attempt's journal fencing token, set with the epoch at launch. */
  readonly fencingToken?: number;
  readonly identity: Identity;
  readonly mediatorIdentity: Identity;
  placements: readonly { endpoint: string; instanceId: string }[];
  /** The caller the run was admitted for, set at launch: whose grant the run's own caller is
   *  checked against ({@link RunHosting.admittedCaller}). */
  caller?: EpCaller;
  /** The run's admission, set at launch: what bounds the run's spawns ({@link RunHosting.runAdmission}). */
  admission?: RunAdmission;
  /** Set once the connection is up; a slot reserved before that holds neither. */
  nc?: NatsConnection;
  mediatorNc?: NatsConnection;
  drive?: RunHostDrive;
  activated?: boolean;
  outcome?: RunHostOutcome;
  /** The current credential, re-minted in place by the renewal loop; the authenticator reads it
   *  on every (re)connect. Undefined on an open mesh. */
  creds?: string;
  mediatorCreds?: string;
  /** Signerless renewal refused or unadoptable: last-good stays in place, nothing is minted. */
  renewalDebt?: { at: number; reason: string };
}
