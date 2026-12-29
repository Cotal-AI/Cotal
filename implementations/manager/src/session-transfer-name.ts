/** One name of a session's transfer (SPEC 13.22), from the host's answer to its retirement. The Manager signs in with it
 *  itself and no agent runs under it. Its token stays in this process. */
import { createHash, randomBytes } from "node:crypto";
import { ARTIFACTS_ENDPOINT, CotalEndpoint, EpEnvelopeError, principalKey, rejectionText, SESSION_TRANSFER_SIDES, sessionTransferActor, type ArtifactsCaller, type SessionTransferReceiver, type SessionTransferSide } from "@cotal-ai/core";
import type { ManagerConfig } from "./manager-config.js";
import type { TeardownTarget } from "./retirement.js";

export interface TransferNameHost {
  space: string;
  servers: string | undefined;
  authority: NonNullable<ManagerConfig["remoteAuthority"]>;
  retirement: {
    /** Write the name's retirement down now, and begin it at `at` or when a Manager starts. */
    recordAt(target: TeardownTarget, at: number): void;
    /** Begin the retirement written down for this lifecycle. */
    begin(lifecycleUid: string): void;
    /** What this Manager still retires under the name. */
    held(name: string): unknown;
  };
}

export class TransferName {
  private ended = false;
  private constructor(private readonly host: TransferNameHost, readonly actor: string, readonly lifecycleUid: string,
    /** The receiver as the host recorded it. The source's name carries it, the target's does not. */
    readonly receiver: SessionTransferReceiver | undefined, private readonly signIn: { bearer: () => Promise<string>; sentinelCreds: string }) {}

  /** Ask the host for the name, for the person's request `served` that it observed itself. */
  static async take(host: TransferNameHost, transfer: string, side: SessionTransferSide, served: string, until: number): Promise<TransferName> {
    const { owner, enrollManagedAgent, exchangeAgentToken } = host.authority;
    if (!enrollManagedAgent || !exchangeAgentToken) throw new EpEnvelopeError("unimplemented", "the host of this space gives out no name for a session transfer", undefined, "not-executed");
    const actor = sessionTransferActor(transfer, side), actorToken = randomBytes(32).toString("base64url");
    // As for an agent: the name is taken again only when its earlier lifecycle is retired.
    if (host.retirement.held(actor)) throw new EpEnvelopeError("unavailable", "an earlier request for this transfer is still being ended; ask again in a moment", undefined, "not-executed");
    let material: Awaited<ReturnType<typeof enrollManagedAgent>>;
    try {
      material = await enrollManagedAgent({
        target: { actor, tokenHash: createHash("sha256").update(actorToken, "utf8").digest("hex"), capabilities: [SESSION_TRANSFER_SIDES[side].capability] },
        spawn: { served },
      });
    } catch (e) {
      if (e instanceof EpEnvelopeError) throw e;
      throw new EpEnvelopeError("unavailable", `the host of this space gave out no name for this transfer: ${rejectionText(e)}`, undefined, "not-executed");
    }
    host.retirement.recordAt({ id: principalKey(material.owner, actor).key, name: actor, lifecycleUid: material.lifecycleUid, userOwner: material.owner }, until);
    const name = new TransferName(host, actor, material.lifecycleUid, material.receiver, {
      bearer: () => exchangeAgentToken({ exchangeUrl: material.agentBearerExchangeUrl, owner, actor, actorToken }), sentinelCreds: material.sentinelCreds,
    });
    try {
      // The first exchange makes the lifecycle current, and only a current one can be retired.
      await name.signIn.bearer();
      if (material.owner !== owner) throw new EpEnvelopeError("permission-denied", "the host gave out this transfer's name for another person", undefined, "not-executed");
    } catch (e) {
      name.end();
      if (e instanceof EpEnvelopeError) throw e;
      throw new EpEnvelopeError("unavailable", `this transfer's name could not sign in: ${rejectionText(e)}`, undefined, "not-executed");
    }
    return name;
  }

  /** Sign in, run `work` with the space's file service, and sign out. */
  async use<T>(work: (files: ArtifactsCaller) => Promise<T>): Promise<T> {
    const { space, servers, authority: { owner } } = this.host;
    if (this.ended) throw new Error("this transfer's name is ended");
    const ep = new CotalEndpoint({
      space, servers, lifecycleUid: this.lifecycleUid, card: { name: this.actor, kind: "endpoint", owner, actor: this.actor }, ...this.signIn,
      channels: [], consume: false, registerPresence: false, watchPresence: false, watchChannels: false,
    });
    const report = (e: Error): void => console.error(`! ${this.actor}: ${e.message}`);
    ep.on("error", report);
    ep.on("warning", report);
    try {
      await ep.start();
      return await work(ep);
    } finally { await ep.stop().catch(report); }
  }

  /** Whether the space has a file service that answers this name. */
  async checkFiles(): Promise<void> {
    try { await this.use((files) => (files as CotalEndpoint).describeService(ARTIFACTS_ENDPOINT)); }
    catch (e) {
      throw new EpEnvelopeError("unimplemented", `no file service answered in this space, so no session can go through it: ${rejectionText(e)}`, undefined, "not-executed");
    }
  }

  /** Retire the name. */
  end(): void {
    if (this.ended) return;
    this.ended = true;
    this.host.retirement.begin(this.lifecycleUid);
  }
}
