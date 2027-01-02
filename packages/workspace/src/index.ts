/** @module index */
export * from "./advisory-lock.js";
export * from "./boundary-hold.js";
export * from "./extension-mutation.js";
export * from "./auth-paths.js";
export * from "./agent-secrets.js";
export * from "./agent-health.js";
export * from "./bin-path.js";
export * from "./desktop-app-copy.js";
export * from "./codex-selection.js";
export * from "./cloud-login.js";
export * from "./colors.js";
export * from "./connect.js";
export * from "./static-label-purger.js";
export * from "./display-label-seal-owed.js";
export * from "./cotal-config.js";
export * from "./control-target.js";
export * from "./default-agent.js";
export * from "./default-persona.js";
export * from "./official-connectors.js";
export * from "./official-runtimes.js";
export * from "./extensions.js";
export * from "./extension-core-peer.js";
export * from "./harness-install.js";
export * from "./connector-retention.js";
export { keepRunningVersion } from "./running-version.js";
export { forgetEndedPrograms, keptVersionRuns, markGoing } from "./running-records.js";
export { connectorSetKey } from "./connector-set-key.js";
export * from "./materialize.js";
export * from "./local-process.js";
export * from "./seat-record-path.js";
export * from "./local-stop.js";
export * from "./web-session.js";
export * from "./maintenance.js";
export * from "./restore-gate-proof.js";
export * from "./store-entries.js";
export * from "./manager-shutdown.js";
export * from "./manager-name.js";
export { loadRoster } from "./manager-roster.js";
export * from "./seat-cap.js";
export * from "./serve-choice.js";
export * from "./manager-max-agents.js";
export * from "./manager-max-sessions.js";
export * from "./team-starts.js";
export * from "./flags.js";
// Lifted to @cotal-ai/core so the connector roster escapes presence text by the same rule;
// re-exported here so the package surface is unchanged.
export { boundedValue, oneLine } from "@cotal-ai/core";
export * from "./output.js";
export * from "./local-write.js";
export * from "./preferences.js";
export * from "./updates.js";
export * from "./update-settings.js";
export * from "./update-fallback.js";
export * from "./update-timing.js";
export * from "./update-windows-state.js";
export * from "./update-recovery.js";
export * from "./execution-identity.js";
export { chatNode, ChatNodeRefused } from "./chat-node.js";
export { windowsAgentPath } from "./windows-agent-path.js";
export {
  claimLocalLaunchClosure, claimUpdateClosureAccess, deferredUpdateActivation, installationWriter,
  linuxUpdateActivationFenced, liveUpdateClosureOwner, recordUpdateActivation, updateActivationBlocked, updateClosureChildEnv,
  updateClosureOwner, waitForLocalLaunchClosure, waitForUpdateClosure,
} from "./update-closure.js";
export * from "./update-check.js";
export * from "./update-attempt-notice.js";
export * from "./chat-name.js";
export * from "./present.js";
export * from "./space-streams.js";
export * from "./prompt-input.js";
export * from "./provenance.js";
export * from "./mesh-registry.js";
export * from "./cotal-home.js";
export * from "./computer-record.js";
export * from "./from-cloud-notice.js";
export * from "./mcp-consent.js";
export * from "./skills-consent.js";
export * from "./agent-app-start-hold.js";
export * from "./agent-apps-from-cloud.js";
export * from "./full-access.js";
export * from "./prepared-spaces.js";
export * from "./trusted-projects.js";
export * from "./join-target.js";
export * from "./registration-policy.js";
export * from "./native-migration.js";
export * from "./discovery-login.js";
export * from "./broker-policy.js";
export * from "./idp-url.js";
export * from "./broker-display.js";
export * from "./broker-url.js";
export * from "./mesh-target.js";
export * from "./messaging.js";
export * from "./history-read-grants.js";
export * from "./preflight.js";
export * from "./render.js";
export * from "./renewal.js";
export * from "./secret-store-fs.js";
export * from "./hosted-runtime.js";
export * from "./seat-checkpoint.js";
export * from "./space.js";
export * from "./space-host.js";
export * from "./space-segmentation.js";
export * from "./system-rotation.js";
export * from "./telemetry.js";
export * from "./win-cmd.js";
export * from "./pid.js";
export { bootIdentity, isBootIdentity } from "./connector-holder-identity.js";
export { STOPPED_WAKE_WORK_WARNING } from "./stopped-wake.js";
export { darwinProcessBinding, type DarwinProcess, type DarwinProcessBinding } from "./darwin-process.js";
export { endProcessTreeWith, endWindowsProcessTree, WINDOWS_TREE_END_DEADLINE_MS, WINDOWS_TREE_END_HELPER_MS, win32ProcessBinding, win32ProcessBindingFromCopy, windowsAccountPath, withWindowsUpdateIdentity, windowsCommandLine, windowsEnvironmentBlock, type Win32ProcessBinding, type Win32ProcessPin, type Win32TreePin } from "./win32-process.js";
export { managerMachineId, osMachineId, SYSTEM_ID_SOURCES, type OsMachineId, type Win32SystemIdSource } from "./machine-identity.js";
export { custodyRequest, custodyStatus, isCustodyPipe, startWin32Custodian, type CustodyRequest, type CustodyStatus, type Win32Custody } from "./win32-custody.js";
export * from "./progress.js";
export * from "./service-login-stores.js";
export * from "./service-definition.js";
export * from "./service-adapter.js";
export * from "./service-preset.js";
export * from "./deprecated-daemon-entries.js";
export * from "./service-startup.js";
export * from "./service-custody.js";
export * from "./service-identity.js";
export * from "./service-stop.js";
export * from "./service-observation.js";
export * from "./service-target.js";
export * from "./service-extension-metadata.js";
export * from "./endpoint-contract.js";
export * from "./mesh-manifest-schema.js";
export {
  MAX_RESUME_COMMIT_BYTES,
  MAX_RESUME_CONTROL_BYTES,
  parseResumeCommitArgs,
  parseResumeControlArgs,
  parseResumeFinalizeArgs,
  parseResumeInventory,
  resumeAgentSchema,
  resumeAgentUidSchema,
  resumeDigestSchema,
  resumeLabelSchema,
  type ResumeInventory,
} from "./resume-inventory.js";
export * from "./launch-persona.js";
export * from "./skill-library.js";
export * from "./seat-skills.js";

export {
  LOCAL_INPUT_LIMIT, localRecordAccess, readLocalRecordSource, unsearchableFolder, shellPath,
  localRecordName, protectedFileAccessAvailable, assertProtectedFileAccess, prepareCotalHomeForWrite,
  assertCotalHomeWriteProtection, localRecordObject, localRecordText, privateGroupGap, protectedPathPolicy,
  localWriterGap, openFolderWriterGap, assertProtectedEntry, protectedLocalDirectory, protectedResolvedDirectory, directoryWriteRepair,
  protectedLocalEntry, protectedLocalEntries, protectedCredentialReference, credentialFileExposure,
  assertExternalCredentialExport, decodeLocalJson, ProtectedRecordStore,
  type LocalRecordAccess, type SavedLocalRecord, type LocalRecordSnapshot, type AccountDatabase, type ProtectedPathPolicy,
} from "./protected-records.js";
export { windowsWriterGap, type WindowsAce, type WindowsSecurity } from "./windows-writer-gap.js";
export { localWriterGapWin32 } from "./windows-writer-check.js";
export { keepPrivateDir, keepSecretFile, lookBeforeHardening, windowsHomeAcl, windowsHomeWriteProblem } from "./private-dir.js";
export { windowsFolderPermissions, windowsFolderReviewFile } from "./folder-permissions-win32.js";
export * from "./agent-grants.js";
export * from "./signer-export.js";
export * from "./credential-actions.js";
export * from "./endpoint-actions.js";
export * from "./endpoint-caller.js";
export * from "./endpoint-evict.js";
export * from "./holder-liveness.js";
export * from "./daemon-endpoint-registration.js";
export * from "./request-account.js";
export * from "./daemon-endpoint-material.js";
export * from "./daemon-endpoint-bootstrap.js";
export * from "./system-signing-seed.js";
export * from "./broker-revocation.js";
export { laterRevocations, recordSupersededAccount, spaceAuthRootChainSha256 } from "./account-history.js";
export * from "./terminal-seat.js";
