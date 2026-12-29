import { EpEnvelopeError, isIssuedCaller, type EpCaller, type StatedPublisherConnection } from "@cotal-ai/core";
import type { MsgHdrs, NatsConnection } from "@nats-io/transport-node";
import { withTimeout } from "./manager-timeout.js";

export type LiveManagerCommand = "spawn" | "run-start";
type Target = { space: string; owner: string; actor: string; lifecycleUid: string };
type Decision = { decision: "allowed" | "denied" | "unavailable" };

/** Trusted, space-bound authority supplied by the embedding host. */
export interface LiveManagerAuthority {
  space: string;
  dataAccount: string;
  requestAccount: string;
  /** Enabled only after the actual effect issuer supports this command on the dedicated rail. */
  commands: readonly LiveManagerCommand[];
  /** The registered Manager whose issuer owns these requests. A class subject can still narrow by owner. */
  callerOwner?: string;
  /** Opens a fresh request-account connection with only the dedicated reader rows. The host
   *  verifies the current broker imports and the connected account against the deployment pins. */
  openRequestConnection(signal: AbortSignal): Promise<{ nc: NatsConnection; account: string }>;
  /** Uses a complete trusted broker census against the expected server inventory. */
  resolveBrokerServer(publisher: StatedPublisherConnection, signal: AbortSignal): Promise<string | undefined>;
  resolveLiveRightsCaller(input: { owner: string; actor: string; serverId: string; cid: number; generation?: string }, signal: AbortSignal): Promise<Target>;
  readLiveCapability(target: Target, capability: "spawn" | "run", signal: AbortSignal): Promise<Decision>;
  /** Private handoff to a co-hosted issuer; installed before the service starts. */
  observeRequest?(message: { subject: string; headers?: MsgHdrs; data: Uint8Array; admittedAtMonotonicMs: number }): void;
  /** Create-only across Managers serving this space; retained for the caller's lifecycle.
   *  An uncertain claim or exhausted storage refuses. */
  claimNonce(target: Target, nonce: string, signal: AbortSignal): Promise<"claimed" | "used" | "unavailable">;
}

const MAX_READ_MS = 2_000;

function unavailable(): EpEnvelopeError {
  return new EpEnvelopeError("unavailable", "the Manager could not verify the current live authority", undefined, "not-executed");
}

export class LiveManagerRequest {
  private readonly target: Target;
  private deadline: number;

  constructor(private readonly authority: LiveManagerAuthority, space: string, private readonly caller: EpCaller,
    private readonly publisher: StatedPublisherConnection, private readonly receivedAt: number) {
    this.target = { space, owner: caller.owner, actor: caller.actor, lifecycleUid: caller.uid };
    this.deadline = receivedAt + MAX_READ_MS;
  }

  private async read<T>(read: (signal: AbortSignal) => Promise<T>, distinguishDenial = false): Promise<T> {
    const remaining = Math.min(MAX_READ_MS, Math.floor(this.deadline - performance.now()));
    if (remaining <= 0) throw unavailable();
    const signal = AbortSignal.timeout(remaining);
    let result: T;
    try { result = await withTimeout(read(signal), remaining, "live authority timed out"); }
    catch (error) {
      if (distinguishDenial && error instanceof EpEnvelopeError && error.code === "permission-denied")
        throw new EpEnvelopeError(error.code, error.message, undefined, "not-executed");
      throw unavailable();
    }
    if (signal.aborted || performance.now() >= this.deadline) throw unavailable();
    return result;
  }

  async assertAdmission(): Promise<void> {
    const { authority, target, publisher, caller } = this;
    if (authority.space !== target.space)
      throw new EpEnvelopeError("permission-denied", "the request is outside this Manager's space", undefined, "not-executed");
    const serverId = await this.read(signal => authority.resolveBrokerServer(publisher, signal));
    if (!serverId || !/^N[A-Z2-7]{55}$/.test(serverId)) throw unavailable();
    const admission = await this.read(signal => authority.resolveLiveRightsCaller({ owner: target.owner, actor: target.actor, serverId, cid: publisher.cid,
      ...(isIssuedCaller(caller) ? { generation: caller.generation } : {}) }, signal), true);
    if (!admission) throw unavailable();
    if (admission.space !== target.space || admission.owner !== target.owner || admission.actor !== target.actor || admission.lifecycleUid !== target.lifecycleUid)
      throw new EpEnvelopeError("permission-denied", "the broker connection does not hold this live caller admission", undefined, "not-executed");
    if (authority.callerOwner !== undefined && authority.callerOwner !== target.owner)
      throw new EpEnvelopeError("permission-denied", "this Manager cannot start work for another owner", undefined, "not-executed");
  }

  capDeadline(ms: number): void { this.deadline = Math.min(this.deadline, this.receivedAt + ms); }

  startEffectCheck(ms: number): void { this.deadline = Math.min(this.receivedAt + ms, performance.now() + MAX_READ_MS); }

  async assertCapability(command: LiveManagerCommand): Promise<void> {
    const result = await this.read(signal => this.authority.readLiveCapability(this.target, command === "run-start" ? "run" : "spawn", signal));
    if (result?.decision === "denied")
      throw new EpEnvelopeError("permission-denied", `the caller's current grant does not permit ${command}`, undefined, "not-executed");
    if (result?.decision !== "allowed") throw unavailable();
  }

  async claimNonce(nonce: string): Promise<void> {
    const claim = await this.read(signal => this.authority.claimNonce(this.target, nonce, signal));
    if (claim === "used") throw new EpEnvelopeError("conflict", "this live request nonce was already used", undefined, "not-executed");
    if (claim !== "claimed") throw unavailable();
  }
}
