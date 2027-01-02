import type { KV } from "@nats-io/kv";
import type { ConnectReader } from "./connect-reader.js";
import { findActorUnified, loadActorLedger } from "./ledger.js";
import type { LifecycleRegistry } from "./lifecycle-registry.js";
import { assertMediatedProfilesServed, liveChannelProfileIsMediated } from "./live-channel-admission.js";
import { claimManagerIngressNonce, makeLiveManagerAdmission } from "./live-manager-admission.js";
import { serviceLiveRights } from "./service-live-rights.js";
import type { OpenAuthAuthorityPlaneOptions } from "./service.js";

type Options = Pick<OpenAuthAuthorityPlaneOptions, "dir" | "space" | "liveChannelAdmission" | "liveRightsChannelPolicy" | "liveManagerAdmissionSource">;

export function assertLiveRightsPlaneProfiles(opts: Options): Promise<void> {
  return assertMediatedProfilesServed(opts.dir, opts.space, () => loadActorLedger(opts.dir, { includeUnconfirmedServiceChecked: true }),
    opts.liveChannelAdmission, opts.liveRightsChannelPolicy);
}

export function buildLiveRights(opts: Options, registry: LifecycleRegistry, authKv: () => KV,
  reader: () => ConnectReader, assertServing: () => void) {
  const { dir, space, liveRightsChannelPolicy, liveChannelAdmission, liveManagerAdmissionSource } = opts;
  return liveRightsChannelPolicy ? serviceLiveRights({ dir, space, registry,
    liveRightsChannelPolicy, reader, assertServing,
    ...(liveManagerAdmissionSource ? { claimManagerNonce: (target, nonce) => claimManagerIngressNonce(authKv(), space, target, nonce) } : {}),
    channelAdmission: target => liveChannelProfileIsMediated(dir, target, liveChannelAdmission, findActorUnified(dir, target.owner, target.actor)?.channelProfile) }) : undefined;
}

export function buildLiveAdmission(opts: Options, dataAccount: string, liveRights: ReturnType<typeof buildLiveRights>, authKv: KV) {
  const { space, liveManagerAdmissionSource } = opts;
  return liveRights && liveManagerAdmissionSource ? makeLiveManagerAdmission(space, dataAccount, liveManagerAdmissionSource, liveRights, authKv) : undefined;
}
