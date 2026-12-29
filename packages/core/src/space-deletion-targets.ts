import { JetStreamApiError, type JetStreamManager } from "@nats-io/jetstream";
import {
  aclBucket, anycastBucket, artifactBucket, channelBucket, chatStream, deliveryBucket, dlvStream, dmStream,
  displayLabelStream, inboxStream, isTransferStream, managerBucket, membershipBucket, membersBucket,
  objectStoreStream, presenceBucket, taskStream,
} from "./subjects.js";
import { endpointPlaneStreamNames } from "./endpoint-binding.js";
import { artifactIndexStreamNames } from "./artifact-index-stores.js";
import { eventPayloadStream } from "./event-payloads.js";
import { pluginChannelStream } from "./plugin-channel-route.js";
import { isStreamNotFound } from "./jetstream-missing.js";
import { isPublishPermissionDenied } from "./endpoint-publish-denial.js";

/** Native message stores reserved for an enabled plugin channel rail. */
export function spacePluginStreams(space: string): readonly string[] {
  return [pluginChannelStream(space)];
}

/** An optional owned stream can enter the exact deletion set only when observed. */
export function isOptionalSpaceDeletionStream(space: string, name: string): boolean {
  return name === displayLabelStream(space) || spacePluginStreams(space).includes(name) || isTransferStream(space, name);
}

/** Native streams belonging to one space, including the backing streams of its KV and object buckets. */
export function spaceDeletionStreams(space: string, observedNames: readonly string[] = []): string[] {
  const base = [
    chatStream(space), eventPayloadStream(space), dmStream(space), taskStream(space), inboxStream(space), dlvStream(space),
    `KV_${presenceBucket(space)}`, `KV_${channelBucket(space)}`, `KV_${membersBucket(space)}`,
    `KV_${aclBucket(space)}`, `KV_${membershipBucket(space)}`, `KV_${anycastBucket(space)}`,
    `KV_${deliveryBucket(space)}`, `KV_${managerBucket(space)}`,
    ...endpointPlaneStreamNames(space), objectStoreStream(artifactBucket(space)), ...artifactIndexStreamNames(space),
  ];
  // Both live teardown paths remove transfer stores after the rest of the space.
  return [...base, ...[...spacePluginStreams(space), displayLabelStream(space)].filter((name) => observedNames.includes(name)),
    ...observedNames.filter((name) => isTransferStream(space, name))];
}

/** Try to empty every transfer target before deleting any. The deletes decide what survived. */
export async function purgeTransferStreams(jsm: JetStreamManager, transfers: readonly string[], progress?: {
  submitted: (name: string | null) => void;
  acknowledged: (name: string) => void;
}): Promise<void> {
  for (const stream of transfers) {
    progress?.submitted(stream);
    try {
      const reply = await jsm.streams.purge(stream);
      if (!reply.success) throw new Error("purge was not acknowledged");
      progress?.acknowledged(stream);
    } catch (error) {
      if (!isDefinitePurgeRefusal(error)) throw new Error(`Purge of transfer store ${stream} is unconfirmed`, { cause: error });
    }
    progress?.submitted(null);
  }
}

function isDefinitePurgeRefusal(error: unknown): boolean {
  // JetStream's sealed-stream and deny-purge responses are sent before any purge effect.
  return isStreamNotFound(error) || isPublishPermissionDenied(error) ||
    (error instanceof JetStreamApiError && (error.status === 403 || [10109, 10110].includes(error.code)));
}
