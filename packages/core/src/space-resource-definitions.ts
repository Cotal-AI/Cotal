import type { SpaceResourceDefinition } from "./space-resource-creation.js";
import { CHANNEL_DEFAULTS_KEY, channelBucket, objectStoreStream } from "./subjects.js";
import { channelDeliveryDefaultPatch, channelRegistrySeedEntries, type ChannelRegistryFile } from "./channels.js";
import type { DeliveryClass } from "./types.js";
import {
  endpointAuthorityStoreDefinitions,
  endpointContractStreamConfig,
  endpointDataStreamConfigs,
  endpointSessionStoreDefinition,
  type EndpointStreamOptions,
} from "./endpoint-binding.js";
import { issuedStoreDefinitions } from "./issued-authority.js";
import { admissionStoreDefinition } from "./run-admission.js";
import { artifactIndexBuckets, artifactIndexStoreDefinition } from "./artifact-index-stores.js";
import { prepareDirStoreDefinition } from "./prepare-dir-bucket.js";
import {
  anycastStoreDefinition,
  artifactStoreDefinition,
  membershipStoreDefinition,
  spaceMessageStreamConfigs,
  spaceRegistryStreamConfigs,
  ttlBuckets,
} from "./streams.js";

export { explicitSpaceResourceFields, nativeKvScalarInputDefaults, spaceResourceCreationConfig, type SpaceResourceDefinition } from "./space-resource-creation.js";

/** Collect the native bootstrap inputs without opening a connection or deriving SDK defaults.
 *  Definitions describe creation, not safe updates: authority and artifact verifiers still own
 *  their guards. Neither this value nor its hardening fields authorize provisioning or repair. */
export function spaceResourceDefinitions(space: string, options: EndpointStreamOptions & { pluginChannels?: boolean } = {}) {
  const streams = [
    ...[...spaceMessageStreamConfigs(space, options.pluginChannels), ...spaceRegistryStreamConfigs(space)].map((config) => ({ config, verification: "canonical-backup" as const })),
    ...endpointDataStreamConfigs(space, options).map((config) => ({ config, verification: "declared-fields" as const })),
    { config: endpointContractStreamConfig(space), verification: "contract" as const },
  ];
  const authority = endpointAuthorityStoreDefinitions(space);
  const buckets = [
    ...ttlBuckets(space).map(([bucket, ttl, storage]) => ({ bucket, createOptions: { ttl, storage }, verification: "native-runtime-check-required" as const })),
    { ...membershipStoreDefinition(space), verification: "native-runtime-check-required" as const },
    { ...anycastStoreDefinition(space), verification: "native-runtime-check-required" as const },
    { ...prepareDirStoreDefinition(space), verification: "prepare-dir" as const },
    { ...authority.records, verification: "records" as const },
    { ...authority.auth, verification: "auth" as const },
    ...issuedStoreDefinitions(space).map((definition) => ({ ...definition, verification: "issued" as const })),
    { ...admissionStoreDefinition(space), verification: "admission" as const },
    { ...endpointSessionStoreDefinition(space), verification: "sessions" as const },
    ...artifactIndexBuckets(space).map((bucket) => ({ ...artifactIndexStoreDefinition(bucket), verification: "artifact-index" as const })),
  ];
  const artifact = artifactStoreDefinition(space);
  const resources: SpaceResourceDefinition[] = [
    ...streams.map(({ config, verification }): SpaceResourceDefinition => ({ kind: "stream", stream: config.name, config, verification })),
    ...buckets.map((definition): SpaceResourceDefinition => ({ kind: "kv", stream: `KV_${definition.bucket}`, ...definition })),
    { kind: "object-store", stream: objectStoreStream(artifact.bucket), ...artifact, verification: "artifact" },
  ];
  return {
    kind: "native-space-resource-definitions" as const,
    space,
    resources,
    scope: "native creation inputs; not an ordered mutation plan or full effective schema" as const,
    pendingPolicy: ["full-effective-field-policy", "registry-seed", "default-delivery", "observation-classification", "reconciliation-allowlist", "privileged-apply"] as const,
    completeSpaceSchema: false as const,
    sdkDefaultsExpanded: false as const,
    connectionAuthorityChecked: false as const,
    absenceAuthoritativelyProven: false as const,
    applyPermitted: false as const,
    writes: [] as const,
  };
}

/** Describe native seed/profile precedence without deciding that any row may be written.
 *  The caller supplies the deployment profile; no missing daemon or credential selects it.
 *  Revision-bound observation, validation and guarded application remain separate work. */
export function spaceInitializationDefinitions(space: string, deliveryClass: DeliveryClass, seed?: ChannelRegistryFile) {
  return {
    kind: "native-space-initialization-definitions" as const,
    space,
    registry: { bucket: channelBucket(space), stream: `KV_${channelBucket(space)}` },
    seed: { entries: channelRegistrySeedEntries(seed ?? {}), merge: "specified-fields-overwrite-existing" as const },
    profileDefault: { key: CHANNEL_DEFAULTS_KEY, patch: channelDeliveryDefaultPatch(deliveryClass), condition: "deliveryClass-is-absent" as const },
    order: "seed-before-profile-default; explicit-existing-class-wins" as const,
    scope: "native patch inputs and precedence; not observed rows or a revision-bound write plan" as const,
    observationsComplete: false as const,
    applyPermitted: false as const,
    writes: [] as const,
  };
}
