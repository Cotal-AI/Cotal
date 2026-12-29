import { CorruptExtensionsManifestError, isCommandFailure, isConnectRefusal, isMeshRegistryError, recordUpdateDeferral } from "@cotal-ai/workspace";
import { message } from "./update-process.js";

export function preflightDetail(error: unknown): string {
  return message(error).replace(/[\r\n\u001b]+/g, " ").replace(/(?:[A-Za-z]:[\\/]|\/)[^\s,;"']+/g, "<config path>").slice(0, 500);
}

/** Refusal codes no later attempt can clear by itself: each needs a person, a configuration change or a new release. */
const STANDING = new Set(["USAGE_INVALID", "SCHEMA_INVALID", "PERMISSION_DENIED", "UNSUPPORTED"]);

/** Whether `error` is, by its typed class alone, a refusal that repeats identically until a person acts. A wait that
 *  can end by itself (a workflow in progress, a hand-off, a lock, an unreachable registry) is not one. */
export function standingUpdateRefusal(error: unknown): boolean {
  if (isMeshRegistryError(error) || error instanceof CorruptExtensionsManifestError) return true;
  if (isConnectRefusal(error)) return STANDING.has(error.code);
  return isCommandFailure(error) && error.outcome === "refused" && STANDING.has(error.code) && error.native?.code !== "GENERATION_PENDING";
}

let standingStop: string | undefined;

export function updateStopReason(step: string, error: unknown): string {
  const native = isCommandFailure(error) ? error.native?.code : undefined;
  if (isCommandFailure(error) && error.code === "LIFECYCLE_BLOCKED" && (native === undefined || native === "SEATS_ACTIVE")) return "waiting for agents to stop";
  const code = native ?? (isCommandFailure(error) || isConnectRefusal(error) ? error.code : undefined);
  return `${step} stopped the update${code ? ` (${code})` : ""}; see update-attempt.log`;
}

/** Record the check and its code without copying error text. Only an explicit active-seat refusal proves an agent wait. */
export function updateCheckRefusal(step: string, error: unknown): string {
  const native = isCommandFailure(error) ? error.native?.code : undefined;
  if (isCommandFailure(error) && error.code === "LIFECYCLE_BLOCKED" && native === "SEATS_ACTIVE") return "waiting for agents to stop";
  const code = native ?? (isCommandFailure(error) || isConnectRefusal(error) ? error.code
    : isMeshRegistryError(error) || error instanceof CorruptExtensionsManifestError ? "SCHEMA_INVALID" : undefined);
  return `${step} stopped the update${code && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? ` (${code})` : ""}; see update-attempt.log`;
}

/** The safe reason for a standing stop since the last call. Reading it clears it. */
export function takeStandingStop(): string | undefined {
  const seen = standingStop;
  standingStop = undefined;
  return seen;
}

/** Record why an automatic update stopped before replacement. A standing refusal records nothing here and marks the stop,
 *  and the update's boundary counts it as a failed attempt. Anything else is the deferral it has always been. */
export function recordUpdateStop(version: string, reason: string, error: unknown, step: string): void {
  const checkRefusal = updateCheckRefusal(step, error);
  if (standingUpdateRefusal(error)) standingStop = checkRefusal;
  else recordUpdateDeferral(version, reason, false, false, checkRefusal);
}
