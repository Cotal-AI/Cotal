import { CorruptExtensionsManifestError, isCommandFailure, isConnectRefusal, isMeshRegistryError, recordUpdateCompletion, recordUpdateDeferral } from "@cotal-ai/workspace";
import { message } from "./update-process.js";

/** Refusal codes no later attempt can clear by itself: each needs a person, a configuration change or a new release. */
const STANDING = new Set(["USAGE_INVALID", "SCHEMA_INVALID", "PERMISSION_DENIED", "UNSUPPORTED"]);

/** Whether `error` is, by its typed class alone, a refusal that repeats identically until a person acts. A wait that
 *  can end by itself (a workflow in progress, a hand-off, a lock, an unreachable registry) is not one. */
export function standingUpdateRefusal(error: unknown): boolean {
  if (isMeshRegistryError(error) || error instanceof CorruptExtensionsManifestError) return true;
  if (isConnectRefusal(error)) return STANDING.has(error.code);
  return isCommandFailure(error) && error.outcome === "refused" && STANDING.has(error.code) && error.native?.code !== "GENERATION_PENDING";
}

/** Record why an automatic update stopped before replacement. A standing refusal is recorded as a failed attempt, so
 *  the scheduler counts it and backs off as it does for any failure; anything else stays the existing deferral. */
export function recordUpdateStop(version: string, reason: string, error: unknown, registry = false, standingReason = reason): void {
  if (!standingUpdateRefusal(error)) { recordUpdateDeferral(version, reason, registry); return; }
  if (process.env.COTAL_AUTO_UPDATE === "1") recordUpdateCompletion(version, standingReason, false);
}

export function preflightDetail(error: unknown): string {
  return message(error).replace(/[\r\n\u001b]+/g, " ").replace(/(?:[A-Za-z]:[\\/]|\/)[^\s,;"']+/g, "<config path>").slice(0, 500);
}
