// The stream and inbox provisioning of CotalEndpoint, as an internal component. Moved verbatim from
// endpoint.ts; the endpoint keeps the public methods and forwards to them. Not re-exported by the index.
import type { ConnectionState } from "./endpoint-connection-state.js";
import type { EndpointIdentity } from "./endpoint-identity.js";
import type { EndpointParts } from "./endpoint-parts.js";
import { DeliverPolicy, JetStreamApiCodes } from "@nats-io/jetstream";
import { isJetStreamMissing } from "./jetstream-missing.js";
import { isPermissionDenied } from "./permission-denied.js";
import { createSpaceStreams, dmDurableConfig, dlvDurableConfig, taskDurableConfig } from "./streams.js";
import { dlvStream, dmDurable, dmStream, taskStream, unicastRecvFilter } from "./subjects.js";

/** What the provisioning component reads from its endpoint. State is read when it is used, never
 *  copied, and every method is looked up on the endpoint at call time. */
export interface EndpointProvisioningDeps {
  authed: () => boolean;
  notLiveMsg: () => string;
}

/** One endpoint's stream creation and its privileged durable provisioning: the space's backing
 *  streams, and the DM inbox, DELIVER and TASK durables an agent binds without creating.
 *  Internal: `CotalEndpoint` keeps the public methods and forwards to it. */
export class EndpointProvisioning {
  constructor(private readonly identity: Readonly<EndpointIdentity>, private readonly conn: Readonly<ConnectionState>, private readonly deps: EndpointProvisioningDeps, private readonly parts: Pick<EndpointParts, "consumers">) {}

  private get authed() { return this.deps.authed(); }
  private notLiveMsg() { return this.deps.notLiveMsg(); }

  /** Create the three backing streams for this space (idempotent). Open-mode lazy create;
   *  the same definitions are used by `cotal up` at privileged setup. */
  async ensureStreams(): Promise<void> {
    if (!this.conn.jsm) throw new Error(this.notLiveMsg());
    await createSpaceStreams(this.conn.jsm, this.identity.space);
  }

  /** Create this open space's message streams if they are not there yet, as a consuming endpoint
   *  does when it starts. For a sender that consumes nothing and may be the space's first
   *  participant (#7045). An authenticated broker's streams come from its setup, and its agents may
   *  not create them, so this throws there. */
  async ensureOpenSpaceStreams(): Promise<void> {
    if (this.authed) throw new Error(`the streams of ${this.identity.space} come from its broker's setup on an authenticated space; a sender does not create them`);
    await createSpaceStreams(await this.parts.consumers.manager(), this.identity.space);
  }

  // (v3) The old `provisionMembership` — manager/provisioner-written boot membership at spawn — is GONE.
  // Boot durable membership is now the AGENT self-joining its durable boot channels via the daemon's
  // `ctl.delivery` op at connect ({@link armBootDurableMemberships}), reconciled on outage. The
  // primitive it wrapped, {@link durableJoinFor}, is now driven by the daemon's `ctl.delivery` handler.

  /**
   * Privileged: pre-create an agent's DM inbox durable (auth mode), so the agent can BIND
   * it without holding CONSUMER.CREATE on DM_<space>. The creator sets the filter to
   * inst.<targetId>.* — the agent never gets to choose it, which is what stops a peer from
   * creating a durable filtered to someone else's inbox. Idempotent (byte-identical config),
   * safe to call again on manager restart. The caller must be permissive on DM_<space>.
   */
  async provisionDmInbox(owner: string, actor: string, lifecycleUid: string): Promise<void> {
    await this.ensureDmDurable(owner, actor, lifecycleUid, {});
  }

  /** Check the configured start of a newly issued inbox without moving it. After backup restore
   * this start may be a replay checkpoint; it cannot establish the original issuance boundary. */
  async assertDmAddressInbox(owner: string, actor: string, uid: string, activation: number): Promise<void> {
    if (!Number.isSafeInteger(activation) || activation <= 0) throw new Error("a DM address requires a positive activation revision");
    const space = this.identity.space;
    const jsm = await this.parts.consumers.manager();
    const { config } = await jsm.consumers.info(dmStream(space), dmDurable(owner, actor, uid));
    if (config.filter_subject !== unicastRecvFilter(space, owner, actor) || config.filter_subjects?.length ||
        config.deliver_policy !== DeliverPolicy.StartSequence || !Number.isSafeInteger(config.opt_start_seq) ||
        (config.opt_start_seq ?? 0) <= activation)
      throw new Error("the DM inbox does not start after address activation on the expected recipient filter; do not issue the address");
  }

  /** Idempotent-PER-LIFECYCLE create of a `dm_<o>-<a>-<uid>` durable with its ACTIVATION FRONTIER
   *  (SPEC §8). Info-first: an existing durable (a manager-restart re-provision of the SAME uid, or
   *  the same lifecycle's own restart) is kept as-is, preserving the ORIGINAL frontier — the
   *  activation moment never moves. A fresh lifecycle captures the DM stream's current `last_seq` and
   *  starts delivery at frontier+1, so a same-alias successor inherits none of the predecessor's
   *  pending DMs (its filter is the shared alias subject `inst.>`; the FRONTIER, not the subject, is
   *  the cut).
   *
   *  HONESTY (panel-locked): the no-gap guarantee (a DM published between the capture and the create
   *  lands ABOVE the frontier and is delivered) holds ONLY under ONE provisioner per lifecycle uid —
   *  the manager provisions sequentially, which satisfies it. Under CONCURRENT same-uid provisioners
   *  (a split-brain manager), a higher-frontier winner excludes the loser's N+1..M capture window:
   *  the lost-race branch below keeps the winner's durable unconditionally. No per-uid serialization
   *  or persisted-frontier machinery is added in this slice; concurrent same-uid provisioning is
   *  out-of-contract (at-least-once best-effort). */
  async ensureDmDurable(
    owner: string,
    actor: string,
    lifecycleUid: string,
    opts: { ackWaitMs?: number; inactiveThresholdMs?: number },
  ): Promise<void> {
    const jsm = await this.parts.consumers.manager();
    const stream = dmStream(this.identity.space);
    const name = dmDurable(owner, actor, lifecycleUid);
    try {
      await jsm.consumers.info(stream, name);
      return; // this lifecycle's durable exists — keep its original frontier
    } catch (e) {
      if (!isJetStreamMissing(e, JetStreamApiCodes.ConsumerNotFound)) throw e;
      // Genuinely absent consumer: create it below. A denial is not absence.
    }
    const frontier = (await jsm.streams.info(stream)).state.last_seq;
    try {
      await jsm.consumers.add(stream, dmDurableConfig(this.identity.space, owner, actor, lifecycleUid, { ...opts, activationFrontier: frontier }));
    } catch (e) {
      // A concurrent same-lifecycle provisioner may have won the create with an earlier frontier —
      // if the durable now exists it is authoritative; anything else stays a loud failure.
      try { await jsm.consumers.info(stream, name); return; }
      catch (probeError) {
        // The probe never creates a successful result: it either proves the concurrent winner above,
        // or the original create failure stays authoritative. Preserve a denial from the probe because
        // it names the missing capability more accurately than an unrelated create conflict.
        if (isPermissionDenied(probeError)) throw probeError;
      }
      throw e;
    }
  }

  /**
   * Privileged: pre-create an agent's bind-only Plane-3 DELIVER durable (`dlv_<id>`, filtered to
   * `dlv.<id>`), so the agent can BIND its per-member durable handoff without holding CONSUMER.CREATE
   * on the DLV stream. Same bind-only model as {@link provisionDmInbox}: the creator sets the filter,
   * the agent never does. The trusted reader transfers re-authorized copies onto `dlv.<id>`; the agent
   * acks them via native JetStream (SPEC §8). Idempotent. The caller must be permissive on DLV.
   */
  async provisionDlvInbox(owner: string, actor: string, lifecycleUid: string): Promise<void> {
    const jsm = await this.parts.consumers.manager();
    await jsm.consumers.add(dlvStream(this.identity.space), dlvDurableConfig(this.identity.space, owner, actor, lifecycleUid));
  }

  /**
   * Privileged: pre-create a role's shared TASK work-queue durable (auth mode), so agents
   * of that role can BIND it without holding CONSUMER.CREATE on TASK_<space>. The creator
   * sets the filter to svc.<role>.> — agents never choose it, which stops cross-role drain.
   * Idempotent per role. The caller must be permissive on TASK_<space>.
   */
  async provisionTaskQueue(role: string): Promise<void> {
    const jsm = await this.parts.consumers.manager();
    await jsm.consumers.add(taskStream(this.identity.space), taskDurableConfig(this.identity.space, role));
  }
}
