import { EndpointRefusal } from "./endpoint.js";
import type { HostedManager } from "./protocol.js";

export const managerStatusScopeRefusal = "The broker refused the Manager status request. This account can host the Manager, but the space owner must grant its CLI actor the spawn scope to read status.";

export function isManagerStatusScopeRefused(manager: HostedManager | undefined): boolean {
  return manager?.state === "refused" && manager.lastRefusal === managerStatusScopeRefusal;
}

const failures = {
  "connector-setup-failed": { message: "Cotal could not set up the connections to your agent apps on this computer.", action: "repair" },
  "connector-generation-mismatch": { message: "The agent app connectors do not match this Cotal installation.", action: "repair" },
  "sign-in-required": { message: "Cotal needs a fresh sign-in for this space on this computer.", action: "sign-in" },
  "folder-protection": { message: "Cotal cannot access a folder it needs on this computer.", action: "none" },
  "update-pending": { message: "Cotal must finish updating on this computer before it can start the Manager.", action: "none" },
  "space-unavailable": { message: "Cotal cannot use this space from this computer right now.", action: "none" },
  "permission-denied": { message: "This space has not allowed this computer to start a Manager.", action: "none" },
  "local-state-error": { message: "Cotal cannot use its saved setup for this space on this computer.", action: "none" },
  "manager-cleanup-repair-required": { message: "This space's agent host can't start until an old registration is removed.", action: "repair" },
  "start-failed": { message: "Cotal could not start the Manager on this computer.", action: "repair" },
  "service-manager-silent": { message: (computer: string) => `${computer}'s service manager didn't answer in time, so Managers can't start there yet.`, action: "none" },
} as const;

export type ManagerStartFailureCode = keyof typeof failures;

/** Starting the service again leaves this as it is. Only setting the connectors up once more settles it, which the app offers. */
export const repairConnectorGeneration = "Open the Cotal app on this computer and choose Set up agent apps again.";

export function isManagerStartFailureCode(code: unknown): code is ManagerStartFailureCode {
  return typeof code === "string" && Object.hasOwn(failures, code);
}

/** The report entry for one space. A person may read it on another device, so a sentence about the computer names it. */
export function managerStartFailure(spaceId: string, code: ManagerStartFailureCode, computer: string) {
  const { message, action } = failures[code];
  return { spaceId, code, message: typeof message === "function" ? message(computer) : message, action };
}

export class ManagerStartupError extends Error {
  constructor(readonly code: ManagerStartFailureCode, message: string, readonly next?: string) { super(message); }
}

/** The reason and next step of a launch refused at its connectors. An unfinished update is not a connector
 *  failure, and names its own next step. */
export function connectorRefusal(error: unknown, reason: string): [reason: string, next: string] {
  return error instanceof ManagerStartupError && error.next ? [error.message, error.next]
    : [reason, "correct the connector failure and retry setup; the daemon will also retry automatically"];
}

export function managerStartupCode(error: unknown, fallback: ManagerStartFailureCode = "start-failed"): ManagerStartFailureCode {
  if (error instanceof ManagerStartupError) return error.code;
  if (error instanceof EndpointRefusal && error.code.startsWith("DIR_")) return "folder-protection";
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "EACCES" || code === "EPERM") return "folder-protection";
  if (code === "GENERATION_PENDING") return "update-pending";
  return fallback;
}

export function startupPrerequisiteCode(outcome: string): ManagerStartFailureCode {
  switch (outcome) {
    case "not-registered": case "not-user-auth": case "unreachable": case "account-mismatch": case "unsupported-by-space": return "space-unavailable";
    case "not-signed-in": case "credential-expired": return "sign-in-required";
    case "local-state-error": return "local-state-error";
    default: return "start-failed";
  }
}
