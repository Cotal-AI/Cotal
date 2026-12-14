import { isCommandFailure, isDamagedUpdateRecord, isWaitingRestore, loadExtensionsManifest, readUpdateRecoveryState, recoveryDisposition, unverifiedUpdateRecord, type UpdateRecovery } from "@cotal-ai/workspace";
import { extensionsInventoryMissing } from "../seed/paths.js";

export const manifestRepair = "run `cotal ext seed --repair` to preserve the damaged file and rebuild the built-in inventory";
export const manifestReadRemedy = (error: unknown): string => isCommandFailure(error) && error.remedy ? error.remedy : manifestRepair;

export type UpdatePending =
  | { readonly kind: "none" }
  | { readonly kind: "receipt"; readonly recovery: UpdateRecovery; readonly instruction: string }
  | { readonly kind: "version-mismatch"; readonly extensions: readonly { readonly package: string; readonly version: string }[]; readonly instruction: string }
  | { readonly kind: "unreadable"; readonly source: "receipt" | "manifest"; readonly error: string; readonly instruction: string };

/** Read pending update evidence from metadata only, without seeding or checking package contents. */
export function readUpdatePending(current: string): UpdatePending {
  const state = readUpdateRecoveryState();
  if (isDamagedUpdateRecord(state)) return { kind: "unreadable", source: "receipt", error: unverifiedUpdateRecord, instruction: unverifiedUpdateRecord };
  const recovery: UpdateRecovery | undefined = state.kind === "valid" ? state.record : undefined;
  if (recovery) {
    const decision = recoveryDisposition(recovery);
    return { kind: "receipt", recovery, instruction: decision.action === "active" || decision.action === "restore" && isWaitingRestore(recovery) ? decision.instruction : `Reconciliation pending: ${decision.instruction}` };
  }
  try {
    if (extensionsInventoryMissing()) return { kind: "unreadable", source: "manifest", error: "the extensions inventory is missing", instruction: manifestRepair };
    const extensions = loadExtensionsManifest().extensions
      .filter(entry => entry.pkg.startsWith("@cotal-ai/") && entry.version !== current)
      .map(entry => ({ package: entry.pkg, version: entry.version }));
    return extensions.length ? { kind: "version-mismatch", extensions, instruction: "Reconciliation pending: Run `cotal update` to reconcile this home's extensions." } : { kind: "none" };
  } catch (error) {
    return { kind: "unreadable", source: "manifest", error: error instanceof Error ? error.message : String(error), instruction: manifestReadRemedy(error) };
  }
}
