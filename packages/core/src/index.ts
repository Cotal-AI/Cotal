/** @module index */
export { ReconnectBusyError, requestSafeReconnect } from "./request-safe-reconnect.js";
export * from "./types.js";
export { decodeNatsJwt, nativeNkeySigner } from "./nkey-signer.js";
export { nativeCredsAuthenticator } from "./creds-authenticator.js";
export { retryAfterSeconds } from "./deadline.js";
export * from "./advisory-lock.js";
export { runningTimer, WaitBudget, type RunningTimer } from "./wait-budget.js";
export { slowConnectWithin } from "./slow-connects.js";
export * from "./local-consumer-custody.js";
export * from "./subjects.js";
export { decodeChannelGrantClaims } from "./channel-grants.js";
export * from "./dm-address-fence.js";
export * from "./endpoint-subjects.js";
export * from "./digest-id.js";
export * from "./endpoint-auth-digest.js";
export * from "./endpoint-grants.js";
export * from "./endpoint-coverage.js";
export * from "./service-description.js";
export * from "./registry-contract.js";
export * from "./agent-endpoint.js";
export { protectedBroker, protectedConnection } from "./broker-protected.js";
export * from "./agent-command-list.js";
export * from "./registry-client.js";
export { DISPLAY_LABEL_UPGRADE, labelReadback, purgeFailureText, ChannelLabelPurgeError, purgeDisplayLabelsOnAuth, resolveDisplayLabelCall, type SessionDisplayLabelCommand, type SessionDisplayLabelReply } from "./display-label-client.js";
export * from "./display-label-contract.js";
export { clearDisplayLabels, inspectDisplayLabelStream, openDisplayLabelBucket, preflightDisplayLabelPurge, readDisplayLabels, writeDisplayLabels } from "./display-label-kv.js";
export * from "./display-label-history.js";
export { DISPLAY_LABEL_KIND, DISPLAY_LABEL_LIMIT, displayLabelCaller, displayLabelChannel, nextLabels,
  type DisplayLabelEdit, type DisplayLabelTarget } from "./display-label-record.js";
export type { RegistryNameBindings, RegistryService, RegistryServiceHandle, RegistryServiceInputs } from "./registry-service.js";
export * from "./endpoint-envelope.js";
export {
  recordsBucket, openRecordsBucket, readRecordLeader, LIFECYCLE_HEAD, UID_RESERVATION,
  OBLIGATION_EP_SENTINEL, OBLIGATION, POLICY_VERSION, RETIREMENT_FRONTIER, GOVERN_HEAD,
  RECORD_KINDS, AUTHORITY_KIND_DEFS, callerReadableRecordKind, registerRecordKind,
  recordAtomicKey, recordSpecKey, recordStatusKey, parseRecordKey, isCasLoss,
  writeRefusal, createRecordEntry,
  updateRecordEntry, deleteRecordEntry, assertStatusValue, decodeRecordJson, decodeEntry,
  readRecord, readAtomicRecord, watchRecord,
  type RecordQualifier, type RecordKindDef, type ParsedRecordKey, type MergedRecord,
} from "./endpoint-records.js";
export * from "./lifecycle-state.js";
export * from "./environment-manager-grants.js";
export * from "./lifecycle-saga.js";
export * from "./native-uid-custody.js";
export * from "./endpoint-cluster.js";
export * from "./endpoint-journal.js";
export * from "./endpoint-binding.js";
export * from "./endpoint-schema-diff.js";
export * from "./space-resource-definitions.js";
export * from "./space-quiescence-resources.js";
export * from "./space-deletion-targets.js";
export * from "./authority-store-config.js";
export * from "./broker-identity.js";
export * from "./space-schema-observation.js";
export * from "./space-initialization-observation.js";
export * from "./space-initialization-diff.js";
export * from "./stream-schema-diff.js";
export * from "./space-schema-diff.js";
export * from "./endpoint-service.js";
export * from "./endpoint-deregister.js";
export * from "./remote-endpoint-deregister.js";
// The general principal-route serve (`servePrincipalRoute`, any cluster under any endpoint name)
// stays internal: `CotalEndpoint.servePrincipal` serves the `agent` endpoint only (SPEC 13.22).
export {
  serveEndpoint, describeContracts,
  type EpServeIdentity, type EpServeContext, type EpCommandDef, type EpTargetResolver, type EpChildAuthority,
  type EpLedgerAuthority, type EpServeHandle, type EpPrincipalServeContext, type EpPrincipalCommandDef,
  type DescribeView, type DescribeAuthorization, type DescribeAnswer,
} from "./endpoint-serve.js";
export { assertServiceRequestAdmitted } from "./service-request-admission.js";
export { hasStoredOrigin } from "./endpoint-provenance.js";
export * from "./endpoint-describe-observation.js";
export * from "./endpoint-verbs.js";
export * from "./endpoint-invoke.js";
export * from "./endpoint-work.js";
export * from "./run-journal.js";
export * from "./endpoint-action.js";
export * from "./broker-away.js";
export * from "./endpoint-goaleff.js";
export * from "./endpoint-epname.js";
export * from "./endpoint-effects.js";
export * from "./endpoint-checkpoint.js";
export * from "./endpoint-contract-store.js";
export * from "./endpoint-serve-kv.js";
export * from "./endpoint-reconcile.js";
export * from "./endpoint-guard.js";
export * from "./endpoint-handle.js";
export * from "./endpoint-session.js";
export * from "./session-terminal-frames.js";
export * from "./endpoint-virtual.js";
export * from "./endpoint-receipt.js";
export * from "./endpoint-signing.js";
export * from "./signing-key-rotation.js";
export * from "./endpoint-traits.js";
export * from "./safe-pattern.js";
export * from "./resolve.js";
export * from "./presence-ages.js";
export * from "./process-runtime.js";
export { AGENT_ASLEEP_CODE, AGENT_ASLEEP_DETAIL, freshRelaySleepRefusal, presenceText, reportedCondition, sleepingDmNotice, statusCondition } from "./presence-text.js";
export * from "./one-line.js";
export * from "./cleanup.js";
export * from "./connection-cleanup.js";
export * from "./native-connection.js";
export * from "./text-encoding.js";
export * from "./link.js";
export * from "./identity.js";
export * from "./secret-store.js";
export * from "./provision.js";
export * from "./account-claims.js";
export * from "./request-account.js";
export * from "./checked-endpoint-contract.js";
export { receiveCheckedEndpoints, type CheckedReceiverOptions } from "./checked-endpoint-receiver.js";
export type { LiveChannelAdmission, LiveChannelAuthority, LiveChannelAction, LiveChannelDecision,
  LiveRightsAdmission, LiveRightsCallerAuthority, LiveRightsTarget, LiveRightsWireAuthority } from "./live-channel-authority.js";
export { authorizeLiveChannel, liveChannelName, requireLiveChannelRight, resolveLiveRightsRequest } from "./live-channel-authority.js";
export { LIVE_CHANNEL_ENDPOINT, MEDIATED_POST_MAX_PAYLOAD, liveChannelContracts, type LiveChannelJoin, type LiveChannelPage } from "./live-channel-contract.js";
export { LIVE_CHANNEL_FOLLOW, LIVE_CHANNEL_WAIT_MS, type LiveFollowPage, type LiveFollowPosition, type LiveFollowReply } from "./live-channel-contract.js";
export { askLiveRight, canAskLiveRight, checkLiveChannelPost, joinLiveChannel, leaveLiveChannel, readLiveChannelHistory, readLiveChannelPage, readOwnLiveRights } from "./live-channel-client.js";
export type { ChannelPostsOptions, ChannelPostsPage } from "./channel-posts.js";
export { assertMediatedPostContent, MEDIATED_POST_LIFECYCLE_HEADER, mediatedPostMessage } from "./mediated-channel-post.js";
export { isFromSubjectSender } from "./endpoint-messages.js";
export { LIVE_RIGHTS_ASK_COMMAND, MAX_LIVE_RIGHTS_WAIT_MS,
  type LiveCapability, type LiveRight, type LiveRightsAskStatus, type LiveRightsWireAsk, type LiveRightsWireQuery, type LiveRightsWireView } from "./live-rights-wire.js";
export * from "./space-auth.js";
export * from "./streams.js";
export * from "./anycast-requests.js";
export * from "./transfer.js";
export * from "./backup-config.js";
export * from "./backup.js";
export * from "./channels.js";
export * from "./members.js";
export * from "./acls.js";
export { CONFIRM_READ_RULES, ReadRulesUnavailable, ReadRulesWork, readRulesPosition, type ReadRules, type ReadRulesPosition } from "./read-rules.js";
export * from "./membership-feed.js";
export * from "./evict.js";
export * from "./account-connections.js";
export * from "./lease.js";
export * from "./liveness.js";
export * from "./agent-file.js";
export * from "./agent-selection.js";
export * from "./skill-package.js";
export * from "./launch.js";
export * from "./fs-safe.js";
export * from "./replace-file.js";
// Explicit, NOT `export *`, and deliberately so: a star export would put the test-only seam
// `__setPublishLinkForTest` on this package's public root, where any dependent could swap the
// publish primitive of the code that writes secrets. Everything a consumer legitimately needs is
// named here; the seam stays reachable from the suite via a deep import of the module itself.
export {
  createPrivateFileParts,
  createPrivateRecord,
  hardenPrivate,
  hardenPrivateAsync,
  mkSecretDir,
  openPrivateAppend,
  writePrivateRecord,
  writeSecretFile,
  writeSecretFileAtomic,
  writeSecretFileCreateOnly,
  type PrivateFileParts,
} from "./secret-fs.js";
export * from "./launch-material.js";
export * from "./fixed-options.js";
export * from "./control-exchange.js";
export * from "./launch-artifacts.js";
export * from "./launch-process.js";
export { statRuns } from "./proc-stat.js";
export * from "./seat-store.js";
export * from "./connector-config.js";
export * from "./kv-scan.js";
export * from "./jetstream-missing.js";
export * from "./endpoint.js";
export * from "./spaces.js";
export * from "./connector.js";
export * from "./launch-choice.js";
export * from "./connector-setup.js";
export * from "./command.js";
export * from "./runtime.js";
export * from "./startup-confirm.js";
export * from "./loopback.js";
export * from "./managed-handoff.js";
export * from "./agent-identity.js";
export * from "./environment.js";
export * from "./registry.js";
export * from "./auth-provider.js";
export * from "./conversation-selection.js";
export * from "./conversation-approval.js";
export * from "./manager-caller.js";
export * from "./remote-manager-authority.js";
export * from "./remote-manager-capability-authorization.js";
export * from "./remote-service-authority.js";
export * from "./endpoint-capability-policy.js";
export * from "./delegated-recovery.js";
export * from "./canonical.js";
export * from "./artifact.js";
export * from "./artifact-index-stores.js";
export * from "./artifacts-contract.js";
export * from "./artifact-store.js";
export { type ArtifactSource } from "./artifact-source.js";
export * from "./artifacts-client.js";
export * from "./file-sharer.js";
export * from "./session-transfer.js";
export * from "./parts.js";
export * from "./agui-kind.js";
export * from "./tool-view.js";
export * from "./event-channel.js";
export * from "./event-state.js";
export * from "./schema-profile.js";
export * from "./broker-floor.js";
export * from "./broker-tls.js";
export * from "./run-record.js";
export * from "./checkpoint-answer.js";
export * from "./run-notice.js";
export * from "./run-migration.js";
export * from "./run-program.js";
export * from "./run-driver-grants.js";
export * from "./turn-contract.js";
export * from "./manager-contract.js";
export * from "./private-tool-results.js";
export * from "./event-payloads.js";
export * from "./sealed-reply.js";
export * from "./run-host.js";
export * from "./issued-authority.js";
export * from "./grant-bound.js";
export * from "./persona-endpoints.js";
export * from "./issued-store-recreate.js";
export * from "./run-admission.js";
export * from "./run-cancel.js";
export * from "./run-submission.js";
export * from "./run-submission-client.js";
export * from "./issuer-session.js";

export * from "./service-gate.js";

export { parseClosureManifest } from "./contract-manifest.js";
export { armRenewal, jitteredBackoffMs, signInRetryMs } from "./renewal.js";

export {
  channelRoute,
  classifyChannel,
  legacyPluginChannelFilters,
  PLUGIN_CHANNEL_ROOT,
  PLUGIN_FANOUT_DURABLE,
  pluginChannelFilter,
  pluginChannelStream,
} from "./plugin-channel-route.js";
export { SPAWN_VIEW_READS, withLegacyPluginChannelDeny } from "./provision-permission-builders.js";
export { ChannelRegistryReadRefusedError, PLUGIN_CHANNEL_PROJECTION_KEY } from "./plugin-channel-projection.js";
export { readPluginChannelRouteProjection } from "./plugin-channel-projection.js";
export {
  pluginChannelSpaceStateSubject,
  readPluginChannelSpaceState,
  type PluginChannelSpaceSnapshot,
} from "./plugin-channel-space-state.js";
