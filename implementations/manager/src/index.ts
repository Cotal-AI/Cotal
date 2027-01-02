/** @module index */
import "./service-adapter.js"; // self-registers native service metadata and guarded lifecycle hooks
export { runMachineManager } from "./commands.js"; // also registers the control-plane commands
export type { AgentAppCaller, AgentAppRequestKind, ManageAgentApp } from "./manager-agent-apps.js";
export type { ApplicationPathRead } from "./connector-inventory.js";
export type { LiveManagerAuthority } from "./live-ingress-authority.js";

export {
  Manager,
  ManagerInstanceLeaseHeld,
  READINESS_TIMEOUT_MS,
  type ManagerOptions,
  type ManagerStopOptions,
  type ManagerServiceObservation,
  type ManagerServiceIdentity,
  type ManagerMaintenanceState,
  type ManagerResumeIdentity,
  type ManagerResumeAgent,
  type ManagerResumeInventory,
  type ManagerResumeResult,
  type ManagerPreserveFailure,
  type ManagerPreservationPlan,
  type ManagerPreserveOptions,
  type ManagerPreserveResult,
} from "./manager.js";
export {
  parseResumeControlArgs,
  parseResumeCommitArgs,
  parseResumeFinalizeArgs,
  MAX_RESUME_CONTROL_BYTES,
  MAX_RESUME_COMMIT_BYTES,
  type ResumeControlArgs,
} from "./resume.js";
export { SPAWN_INPUT_KEYS, type ManagerStaticReconciliationSweep } from "./manager-service-contract.js";
export { managerBrowserContractSource, managerClusterArtifacts, managerGrantPolicyFor } from "./manager-service-contract.js";
export type { ManagerStatus, ManagerStopImpact } from "./manager-service-contract.js";
export { measureManagerVitals, MANAGER_VITALS_MAX_MOUNTS, MANAGER_VITALS_MAX_MOUNT_BYTES } from "./vitals.js";
export type { ManagerVitals, ManagerVitalsDeps, ComputerVitals, ComputerVitalsDeps } from "./vitals.js";
export { measureComputerVitals } from "./vitals.js";
export { RunHosting, type RunHostingContext } from "./run-hosting.js";
export * as remoteManagerClient from "./remote-authority.js";
export { registerRemoteManagerAuthority } from "./remote-register.js";
export type { RemoteManagerIdentityState } from "./remote-authority.js";
export { createRuntime, requireRuntimeAdopt } from "./runtime/index.js";
export type { Runtime, AgentHandle, AttachSession, RuntimeKind, RuntimeMode } from "./runtime/index.js";
