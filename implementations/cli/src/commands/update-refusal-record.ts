import { CorruptExtensionsManifestError, isCommandFailure, isConnectRefusal, isMeshRegistryError, recordUpdateDeferral } from "@cotal-ai/workspace";

/** Refusal codes no later attempt can clear by itself: each needs a person, a configuration change or a new release. */
const STANDING = new Set(["USAGE_INVALID", "SCHEMA_INVALID", "PERMISSION_DENIED", "UNSUPPORTED"]);

/** Whether `error` is, by its typed class alone, a refusal that repeats identically until a person acts. A wait that
 *  can end by itself (a workflow in progress, a hand-off, a lock, an unreachable registry) is not one. */
export function standingUpdateRefusal(error: unknown): boolean {
  if (isMeshRegistryError(error) || error instanceof CorruptExtensionsManifestError) return true;
  if (isConnectRefusal(error)) return STANDING.has(error.code);
  return isCommandFailure(error) && error.outcome === "refused" && STANDING.has(error.code) && error.native?.code !== "GENERATION_PENDING";
}

let standingStop = false;

/** Whether a stop that returned an exit code recorded itself as standing since the last call. Reading it clears it. */
export function takeStandingStop(): boolean {
  const seen = standingStop;
  standingStop = false;
  return seen;
}

/** Record why an automatic update stopped before replacement. A standing refusal records nothing here and marks the stop,
 *  and the update's boundary counts it as a failed attempt. Anything else is the deferral it has always been. */
export function recordUpdateStop(version: string, reason: string, error: unknown): void {
  if (standingUpdateRefusal(error)) standingStop = true;
  else recordUpdateDeferral(version, reason);
}
