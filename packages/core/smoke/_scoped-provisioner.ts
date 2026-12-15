/**
 * Test-only scoped `DurableProvisioner` helper for smoke suites.
 *
 * Lives under `packages/core/smoke/` so it is never shipped and never importable by `src/`.
 * Each durable-creation method opens a short-lived `provisioner` endpoint pinned to the exact
 * single `ProvisionTarget` for that operation and closes it in `finally`; ACL registry calls use
 * an untargeted `provisioner` (zero DM/DLV/TASK consumer rows).
 */
import { jetstreamManager, type JetStreamManager } from "@nats-io/jetstream";
import { connect, credsAuthenticator, type NatsConnection } from "@nats-io/transport-node";
import {
  CotalEndpoint,
  DEV_OWNER,
  mintCreds,
  mintLifecycleUid,
  newIdentity,
  type DurableProvisioner,
  type ProvisionTarget,
  type SpaceAuth,
} from "@cotal-ai/core";

export interface ScopedProvisionerOpts {
  readonly servers: string;
  readonly space: string;
  readonly auth: SpaceAuth;
  readonly tls?: boolean;
}

export interface SmokeScopedProvisioner extends DurableProvisioner {
  start(): Promise<void>;
  stop(): Promise<void>;
  aclForOwner(principal: string, lifecycleUid: string): Promise<string[] | undefined>;
  assertDmAddressInbox(owner: string, actor: string, lifecycleUid: string, fenceSequence: number): Promise<void>;
}

/** Open a short-lived raw JetStream manager under a `provisioner` credential pinned to
 *  `provisionTarget`, run `work`, and drain/close the connection in `finally`. */
export async function withTargetProvisionerJsm<T>(
  opts: ScopedProvisionerOpts,
  provisionTarget: ProvisionTarget,
  work: (jsm: JetStreamManager, nc: NatsConnection) => Promise<T>,
): Promise<T> {
  if (opts.tls) throw new Error("withTargetProvisionerJsm supports plaintext smoke brokers only");
  const id = newIdentity();
  const creds = await mintCreds(opts.auth, id, "provisioner", { provisionTarget });
  const nc = await connect({
    servers: opts.servers,
    authenticator: credsAuthenticator(new TextEncoder().encode(creds)),
    inboxPrefix: `_INBOX_${id.id}`,
    maxReconnectAttempts: 0,
  });
  try {
    return await work(await jetstreamManager(nc), nc);
  } finally {
    await nc.drain().catch(() => {});
  }
}

/** Open a short-lived `provisioner` endpoint pinned to `provisionTarget` (or untargeted when omitted),
 *  run `work`, and close it in `finally`. */
export async function withTargetProvisioner<T>(
  opts: ScopedProvisionerOpts,
  provisionTarget: ProvisionTarget | undefined,
  work: (ep: CotalEndpoint) => Promise<T>,
): Promise<T> {
  const creds = await mintCreds(
    opts.auth,
    newIdentity(),
    "provisioner",
    provisionTarget ? { provisionTarget } : undefined,
  );
  const ep = new CotalEndpoint({
    space: opts.space,
    servers: opts.servers,
    ...(opts.tls ? { tls: true } : {}),
    creds,
    channels: [],
    consume: false,
    watchPresence: false,
    watchChannels: false,
    registerPresence: false,
    card: { name: "smoke-scoped-provisioner", role: "provisioner", kind: "endpoint" },
  });
  ep.on("error", () => {});
  ep.on("warning", () => {});
  try {
    await ep.start();
    return await work(ep);
  } finally {
    await ep.stop().catch(() => {});
  }
}

/** A drop-in `DurableProvisioner` for smoke harnesses that mints an exact target-pinned `provisioner`
 *  credential per durable operation instead of reusing a single untargeted credential. */
export function scopedProvisioner(opts: ScopedProvisionerOpts): SmokeScopedProvisioner {
  return {
    async start(): Promise<void> {},
    async stop(): Promise<void> {},
    provisionDmInbox(owner: string, actor: string, lifecycleUid: string): Promise<void> {
      return withTargetProvisioner(opts, { owner, actor, lifecycleUid }, (ep) =>
        ep.provisionDmInbox(owner, actor, lifecycleUid),
      );
    },
    provisionDlvInbox(owner: string, actor: string, lifecycleUid: string): Promise<void> {
      return withTargetProvisioner(opts, { owner, actor, lifecycleUid, includeDlv: true }, (ep) =>
        ep.provisionDlvInbox(owner, actor, lifecycleUid),
      );
    },
    provisionTaskQueue(role: string): Promise<void> {
      return withTargetProvisioner(
        opts,
        { owner: DEV_OWNER, actor: "taskqueue", lifecycleUid: mintLifecycleUid(), taskRoles: [role] },
        (ep) => ep.provisionTaskQueue(role),
      );
    },
    commitAcl(principal: string, lifecycleUid: string, allowSubscribe: string[]): Promise<void> {
      return withTargetProvisioner(opts, undefined, (ep) =>
        ep.commitAcl(principal, lifecycleUid, allowSubscribe),
      );
    },
    reissueAcl(principal: string, lifecycleUid: string, allowSubscribe: string[]): Promise<void> {
      return withTargetProvisioner(opts, undefined, (ep) =>
        ep.reissueAcl(principal, lifecycleUid, allowSubscribe),
      );
    },
    aclForOwner(principal: string, lifecycleUid: string): Promise<string[] | undefined> {
      return withTargetProvisioner(opts, undefined, (ep) =>
        ep.aclForOwner(principal, lifecycleUid),
      );
    },
    assertDmAddressInbox(owner: string, actor: string, lifecycleUid: string, fenceSequence: number): Promise<void> {
      return withTargetProvisioner(opts, { owner, actor, lifecycleUid }, (ep) =>
        ep.assertDmAddressInbox(owner, actor, lifecycleUid, fenceSequence),
      );
    },
  };
}
